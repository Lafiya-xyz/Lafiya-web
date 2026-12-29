#!/usr/bin/env node
// Migration lint: enforces unique, strictly increasing Supabase migration
// versions and a canonical filename shape.
//
// Supabase keys supabase_migrations.schema_migrations on the numeric version
// prefix, so two files sharing a version can silently skip one of them, and
// out-of-order versions make the applied history depend on filename sort.
//
// Usage: node scripts/lint-migrations.mjs [migrationsDir]
// Exits non-zero with an actionable message on the first violation.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILENAME_RE = /^(\d{14})_[a-z0-9_]+(\.nontransactional)?\.sql$/;

/**
 * Validate a list of migration filenames.
 *
 * Returns `{ ok: true, files, versions }` or `{ ok: false, message }` so the
 * rules can be unit-tested without spawning the CLI.
 */
export function lintMigrationFiles(names) {
  const files = [...names].filter((name) => name.endsWith('.sql')).sort();

  if (files.length === 0) {
    return { ok: true, files, versions: [] };
  }

  const seen = new Map();
  const versions = [];
  let previousVersion = null;
  let previousFile = null;

  for (const file of files) {
    const match = FILENAME_RE.exec(file);
    if (!match) {
      return {
        ok: false,
        message:
          `Malformed migration filename: ${file}\n` +
          `  Expected: <14-digit version>_<lower_snake_case>.sql\n` +
          `  Example:  20260820130000_add_widgets_table.sql`,
      };
    }

    const version = match[1];

    if (seen.has(version)) {
      return {
        ok: false,
        message:
          `Duplicate migration version ${version}:\n` +
          `  ${seen.get(version)}\n` +
          `  ${file}\n` +
          `  Rename one file to a unique later timestamp (e.g. ${nextVersion(version)}).\n` +
          `  If a remote database already recorded ${version}, reconcile it with\n` +
          `  \`supabase migration repair\` — see docs/operations/migration-history-repair.md.`,
      };
    }
    seen.set(version, file);
    versions.push(version);

    if (previousVersion !== null && version <= previousVersion) {
      return {
        ok: false,
        message:
          `Migration versions are not strictly increasing:\n` +
          `  ${previousFile} (${previousVersion})\n` +
          `  ${file} (${version})\n` +
          `  A new migration must use a version later than the newest one on main.\n` +
          `  Rebase and re-timestamp the migration instead of reordering history.`,
      };
    }

    previousVersion = version;
    previousFile = file;
  }

  return { ok: true, files, versions };
}

// ---------------------------------------------------------------------------
// Lock-safe DDL rules (issue #1089)
//
// Long-running DDL on large or partitioned tables must not hold ACCESS EXCLUSIVE
// locks for unbounded time. These rules are static and conservative: they only
// fire on statements that are known to take a strong lock, and they are skipped
// for `*.nontransactional.sql` migrations, which are applied outside a
// transaction by scripts/run-migrations.mjs and are expected to manage their
// own timeouts.
// ---------------------------------------------------------------------------

const LARGE_TABLE_THRESHOLD = 100_000;

/** Strip SQL comments and string literals so rules match real statements only. */
export function stripSqlNoise(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

/** Split a migration into individual statements (naive but adequate for lint). */
export function splitStatements(sql) {
  return stripSqlNoise(sql)
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

const CREATE_INDEX_RE = /\bcreate\s+(unique\s+)?index\b/i;
const CONCURRENTLY_RE = /\bconcurrently\b/i;
const ADD_CONSTRAINT_RE = /\balter\s+table\b[\s\S]*?\badd\s+constraint\b/i;
const NOT_VALID_RE = /\bnot\s+valid\b/i;
const SET_TIMEOUT_RE = /\bset\s+(local\s+)?(lock_timeout|statement_timeout)\b/i;

/**
 * Lint a single migration's SQL for lock-safe DDL.
 *
 * Returns an array of human-readable violation strings (empty when clean).
 * `options.largeTables` is a set of lower-cased table names known to be large;
 * when omitted, every table is treated as large (the safe default).
 */
export function lintLockSafeDdl(sql, file, options = {}) {
  const violations = [];
  const largeTables = options.largeTables ?? null;
  const statements = splitStatements(sql);

  const hasLockTimeout = statements.some((s) => SET_TIMEOUT_RE.test(s));

  for (const statement of statements) {
    // 1. CREATE INDEX on a large table must use CONCURRENTLY.
    if (CREATE_INDEX_RE.test(statement) && !CONCURRENTLY_RE.test(statement)) {
      const table = /\bon\s+(?:only\s+)?([a-z0-9_."]+)/i.exec(statement)?.[1];
      const isLarge =
        !largeTables || !table || largeTables.has(table.replace(/"/g, '').toLowerCase());
      if (isLarge) {
        violations.push(
          `${file}: CREATE INDEX on a large table must use CONCURRENTLY ` +
            `(statement: ${statement.slice(0, 60).replace(/\s+/g, ' ')}…)`,
        );
      }
    }

    // 2. ADD CONSTRAINT must be NOT VALID so validation can happen separately.
    if (ADD_CONSTRAINT_RE.test(statement) && !NOT_VALID_RE.test(statement)) {
      violations.push(
        `${file}: ADD CONSTRAINT must be declared NOT VALID and validated separately ` +
          `(statement: ${statement.slice(0, 60).replace(/\s+/g, ' ')}…)`,
      );
    }
  }

  // 3. Any migration that takes a strong lock must set a lock/statement timeout.
  const takesStrongLock = statements.some(
    (s) => CREATE_INDEX_RE.test(s) || ADD_CONSTRAINT_RE.test(s),
  );
  if (takesStrongLock && !hasLockTimeout) {
    violations.push(
      `${file}: migration performs lock-taking DDL without SET lock_timeout / statement_timeout`,
    );
  }

  return violations;
}

function nextVersion(version) {
  const bumped = BigInt(version) + 10000n;
  return bumped.toString().padStart(14, '0');
}

function main() {
  const migrationsDir = resolve(process.argv[2] ?? 'supabase/migrations');

  let entries;
  try {
    entries = readdirSync(migrationsDir);
  } catch (err) {
    console.error(
      `\n[migration-lint] Could not read migrations directory ${migrationsDir}: ${err.message}\n`,
    );
    process.exit(1);
  }

  const names = entries.filter((name) => statSync(join(migrationsDir, name)).isFile());
  const result = lintMigrationFiles(names);

  if (!result.ok) {
    console.error(`\n[migration-lint] ${result.message}\n`);
    process.exit(1);
  }

  // Lock-safe DDL rules apply to transactional migrations only; files ending in
  // `.nontransactional.sql` are applied outside a transaction by
  // scripts/run-migrations.mjs and manage their own timeouts.
  const ddlViolations = [];
  for (const file of result.files) {
    if (file.endsWith('.nontransactional.sql')) continue;
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    ddlViolations.push(...lintLockSafeDdl(sql, file));
  }
  if (ddlViolations.length > 0) {
    console.error(`\n[migration-lint] Lock-safe DDL violations:\n  ${ddlViolations.join('\n  ')}\n`);
    process.exit(1);
  }

  if (result.files.length === 0) {
    console.log('[migration-lint] No migration files found; nothing to check.');
    return;
  }

  console.log(
    `[migration-lint] OK — ${result.files.length} migration(s), versions unique and strictly increasing.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
