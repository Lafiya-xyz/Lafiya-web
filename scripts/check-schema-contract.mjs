#!/usr/bin/env node
/**
 * Schema contract checker (issue #1150).
 *
 * Extracts every table and RPC name referenced from the TypeScript AST
 * (including `as`-cast calls such as `(supabase.rpc as any)('name')`) and
 * compares them against the schema built from `supabase/migrations/*.sql`.
 *
 * Reports:
 *   - missing tables (`.from('x')` with no `create table ... x`)
 *   - missing functions (`.rpc('x')` with no `create [or replace] function x`)
 *   - missing arguments (named args passed to an RPC that the migration
 *     does not declare)
 *   - dynamic names the AST cannot resolve (listed for the allowlist)
 *
 * Exit 1 on any mismatch so CI treats this as a hard gate.
 *
 * Usage: node scripts/check-schema-contract.mjs [--json]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const MIGRATIONS_DIR = join(ROOT, 'supabase', 'migrations');
const SCAN_DIRS = ['app', 'lib', 'components', 'packages'];
const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  'dist',
  'build',
  'coverage',
  '.git',
  '__tests__',
  'tests',
  'e2e',
]);

/** Dynamic names the AST cannot resolve, reviewed and allowlisted. */
const DYNAMIC_ALLOWLIST = new Set([
  // e.g. 'app/api/partner/webhooks/deliveries/[id]/replay/route.ts:rpc'
]);

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (
      entry.isFile() &&
      (extname(entry.name) === '.ts' || extname(entry.name) === '.tsx') &&
      !entry.name.endsWith('.d.ts') &&
      !/\.(test|spec)\.tsx?$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Build the schema from migrations.
// ---------------------------------------------------------------------------

function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
}

function parseMigrations() {
  const tables = new Set();
  /** @type {Map<string, Set<string>>} function name -> declared arg names */
  const functions = new Map();

  let files = [];
  try {
    files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();
  } catch {
    return { tables, functions };
  }

  for (const file of files) {
    const sql = stripSqlComments(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));

    const tableRe = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi;
    for (const m of sql.matchAll(tableRe)) tables.add(m[1].toLowerCase());

    const fnRe =
      /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(([\s\S]*?)\)\s*(?:returns|language|as|\$)/gi;
    for (const m of sql.matchAll(fnRe)) {
      const name = m[1].toLowerCase();
      const args = new Set();
      for (const raw of m[2].split(',')) {
        const arg = raw.trim();
        if (!arg) continue;
        // Skip OUT/INOUT-only declarations and unnamed args.
        const parts = arg.split(/\s+/);
        if (parts.length < 2) continue;
        const first = parts[0].replace(/"/g, '').toLowerCase();
        if (['out', 'inout', 'variadic'].includes(first)) continue;
        const argName = first === 'in' ? parts[1]?.replace(/"/g, '') : first;
        if (argName && /^[a-z_][a-z0-9_]*$/.test(argName)) args.add(argName);
      }
      functions.set(name, args);
    }
  }

  return { tables, functions };
}

// ---------------------------------------------------------------------------
// 2. Extract usages from the TypeScript AST.
// ---------------------------------------------------------------------------

function unwrap(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression?.(current))
  ) {
    current = current.expression;
  }
  return current;
}

function stringLiteral(node) {
  const inner = unwrap(node);
  if (!inner) return null;
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return inner.text;
  }
  return null;
}

function propertyName(node) {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  return null;
}

function collectFromFile(file, usages) {
  const source = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const rel = relative(ROOT, file);

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        if (method === 'from' || method === 'rpc') {
          const first = node.arguments[0];
          const name = stringLiteral(first);
          if (name) {
            usages.push({
              kind: method === 'from' ? 'table' : 'rpc',
              name,
              file: rel,
              line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
              args: method === 'rpc' ? extractRpcArgs(node.arguments[1]) : null,
            });
          } else if (first) {
            usages.push({
              kind: 'dynamic',
              name: first.getText(sf).slice(0, 80),
              file: rel,
              line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
              method,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
}

function extractRpcArgs(argNode) {
  const inner = unwrap(argNode);
  if (!inner || !ts.isObjectLiteralExpression(inner)) return null;
  const names = [];
  for (const prop of inner.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) {
      names.push(prop.name.text);
    } else if (ts.isPropertyAssignment(prop)) {
      const key = propertyName(prop.name);
      if (key) names.push(key);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// 3. Compare and report.
// ---------------------------------------------------------------------------

function main() {
  const { tables, functions } = parseMigrations();
  const usages = [];
  for (const dir of SCAN_DIRS) walk(join(ROOT, dir)).forEach((f) => collectFromFile(f, usages));

  const missingTables = new Map();
  const missingFunctions = new Map();
  const missingArgs = new Map();
  const dynamic = new Map();

  for (const usage of usages) {
    const key = `${usage.file}:${usage.line}`;
    if (usage.kind === 'dynamic') {
      if (!DYNAMIC_ALLOWLIST.has(`${key}:${usage.method}`)) {
        dynamic.set(key, usage);
      }
      continue;
    }
    if (usage.kind === 'table') {
      if (!tables.has(usage.name.toLowerCase())) {
        missingTables.set(`${usage.name}@${key}`, usage);
      }
      continue;
    }
    const fnName = usage.name.toLowerCase();
    if (!functions.has(fnName)) {
      missingFunctions.set(`${usage.name}@${key}`, usage);
      continue;
    }
    const declared = functions.get(fnName);
    for (const arg of usage.args ?? []) {
      if (!declared.has(arg.toLowerCase())) {
        missingArgs.set(`${usage.name}.${arg}@${key}`, { ...usage, arg });
      }
    }
  }

  const report = {
    missingTables: [...missingTables.values()],
    missingFunctions: [...missingFunctions.values()],
    missingArguments: [...missingArgs.values()],
    dynamic: [...dynamic.values()],
  };

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const section = (title, items, fmt) => {
      if (!items.length) return;
      console.error(`\n${title} (${items.length}):`);
      for (const item of items) console.error(`  - ${fmt(item)}`);
    };
    section('Missing tables', report.missingTables, (u) => `${u.name} (${u.file}:${u.line})`);
    section('Missing functions', report.missingFunctions, (u) => `${u.name} (${u.file}:${u.line})`);
    section(
      'Missing function arguments',
      report.missingArguments,
      (u) => `${u.name}(${u.arg}) (${u.file}:${u.line})`,
    );
    section(
      'Unresolved dynamic names (add to DYNAMIC_ALLOWLIST if reviewed)',
      report.dynamic,
      (u) => `${u.method}(${u.name}) (${u.file}:${u.line})`,
    );
  }

  const failures =
    report.missingTables.length +
    report.missingFunctions.length +
    report.missingArguments.length +
    report.dynamic.length;

  if (failures > 0) {
    console.error(`\nSchema contract check failed with ${failures} mismatch(es).`);
    process.exit(1);
  }
  console.log('Schema contract check passed: no missing tables, functions or arguments.');
}

main();
