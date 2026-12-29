#!/usr/bin/env node
/**
 * Postgres privilege matrix snapshot (issue #1040).
 *
 * Collects every role × object × privilege for the app schemas after
 * migrations have run, renders it as a sorted, stable YAML document, and
 * compares it with the committed snapshot in supabase/privileges.snapshot.yaml.
 *
 * Modes:
 *   --check (default)  fail if the live database differs from the snapshot
 *   --write            regenerate supabase/privileges.snapshot.yaml
 *
 * Both modes also enforce two assertions:
 *   1. anon (and PUBLIC, which anon inherits) holds no privileges on PHI tables.
 *   2. anon (and PUBLIC) holds no EXECUTE on any function in the app schemas
 *      except the RPCs listed in ANON_RPC_ALLOWLIST.
 *
 * Run against a migrated database as a superuser (the default `postgres` role),
 * otherwise information_schema hides grants the connected role is not part of.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const snapshotPath = resolve(repoRoot, 'supabase/privileges.snapshot.yaml');

// Schemas whose objects and privileges are captured in the snapshot.
export const SNAPSHOT_SCHEMAS = ['public', 'app_auth'];

// Keep in sync with phiTables in eslint.config.mjs (no-wildcard-phi-select).
export const PHI_TABLES = ['public.profiles', 'public.record_revisions', 'public.profile_secrets'];

// RPCs deliberately callable by anon, as granted in their migrations. Keyed by
// schema-qualified name without the argument list. Any addition is a
// privilege change and needs security review via CODEOWNERS.
export const ANON_RPC_ALLOWLIST = new Set([
  'public.get_emergency_card', // 20260821180000_emergency_card_record_updated_at.sql
  'public.consume_emergency_capability', // 20260821170000_emergency_access_capabilities.sql
  'public.approved_clinician_annotations', // 20261101000000_clinician_annotations.sql
  'public.notify_emergency_contacts', // 20260929120000_emergency_contact_notifications.sql
  'app_auth.current_user_id', // 20261023000001_app_auth_uid_wrapper.sql
]);

const ANON_GRANTEES = ['anon', 'PUBLIC'];

const DEFAULT_ACL_OBJECT_TYPES = { r: 'tables', S: 'sequences', f: 'functions', T: 'types', n: 'schemas' };

const schemaList = SNAPSHOT_SCHEMAS.map((s) => `'${s}'`).join(', ');

// Each query returns tab-separated rows. Nulls are coalesced in SQL so every
// column is present in the output.
const QUERIES = {
  schemaUsage: `
    select n.nspname,
      case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end,
      a.privilege_type
    from pg_namespace n
    left join lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a on true
    where n.nspname in (${schemaList})`,

  // information_schema.role_table_grants: grantee PUBLIC is reported as 'PUBLIC'.
  tableGrants: `
    select table_schema, table_name, grantee, privilege_type
    from information_schema.role_table_grants
    where table_schema in (${schemaList})`,

  // pg_proc + aclexplode gives the same grants as information_schema.routine_privileges
  // without relying on its OID-suffixed specific_name, and includes functions
  // that have no explicit ACL (their default ACL grants PUBLIC EXECUTE).
  functions: `
    select n.nspname, p.proname, pg_get_function_identity_arguments(p.oid),
      pg_get_userbyid(p.proowner), p.prosecdef::text,
      coalesce(case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end, ''),
      coalesce(a.privilege_type, '')
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    left join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a on true
    where n.nspname in (${schemaList})`,

  defaultAcl: `
    select coalesce(n.nspname, ''), pg_get_userbyid(d.defaclrole), d.defaclobjtype::text,
      case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end,
      a.privilege_type
    from pg_default_acl d
    left join pg_namespace n on n.oid = d.defaclnamespace
    cross join lateral aclexplode(d.defaclacl) a
    where d.defaclnamespace = 0 or n.nspname in (${schemaList})`,
};

function query(databaseUrl, sql) {
  const output = execFileSync(
    'psql',
    [databaseUrl, '--no-psqlrc', '--tuples-only', '--no-align', '--field-separator', '\t', '--command', sql],
    { encoding: 'utf8' },
  );
  // Do not trim: a trailing empty field would shift columns.
  return output
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'));
}

function addGrant(target, role, privilege) {
  if (!role || !privilege) return;
  target[role] ??= new Set();
  target[role].add(privilege);
}

function freezeGrants(grants) {
  const out = {};
  for (const role of Object.keys(grants).sort()) {
    out[role] = [...grants[role]].sort();
  }
  return out;
}

/**
 * Builds the snapshot object from raw rows. Pure, so the test suite can
 * exercise it with fixture rows.
 */
export function buildSnapshot({ schemaUsage, tableGrants, functions, defaultAcl }) {
  const schemas = {};
  for (const [schema, role, privilege] of schemaUsage) {
    schemas[schema] ??= {};
    addGrant((schemas[schema].grants ??= {}), role, privilege);
  }

  const tables = {};
  for (const [schema, table, role, privilege] of tableGrants) {
    const key = `${schema}.${table}`;
    tables[key] ??= {};
    addGrant(tables[key], role, privilege);
  }

  const routines = {};
  for (const [schema, name, args, owner, securityDefiner, role, privilege] of functions) {
    const key = `${schema}.${name}(${args})`;
    routines[key] ??= { owner, security_definer: securityDefiner === 'true', grants: {} };
    addGrant(routines[key].grants, role, privilege);
  }

  const defaults = {};
  for (const [schema, defRole, objType, role, privilege] of defaultAcl) {
    const scope = schema || 'global';
    const key = `${defRole} in ${scope} for ${DEFAULT_ACL_OBJECT_TYPES[objType] ?? objType}`;
    defaults[key] ??= {};
    addGrant(defaults[key], role, privilege);
  }

  return {
    schema_usage: mapValues(schemas, (s) => ({ grants: freezeGrants(s.grants ?? {}) })),
    tables: mapValues(tables, freezeGrants),
    functions: mapValues(routines, (r) => ({
      owner: r.owner,
      security_definer: r.security_definer,
      grants: freezeGrants(r.grants),
    })),
    default_privileges: mapValues(defaults, freezeGrants),
  };
}

function mapValues(object, fn) {
  const out = {};
  for (const key of Object.keys(object).sort()) out[key] = fn(object[key]);
  return out;
}

/** Returns the privilege policy violations in a snapshot. Empty when compliant. */
export function findPrivilegeProblems(snapshot) {
  const problems = [];

  for (const table of PHI_TABLES) {
    const grants = snapshot.tables[table] ?? {};
    for (const role of ANON_GRANTEES) {
      if (grants[role]?.length) {
        problems.push(`${table}: ${role} holds ${grants[role].join(', ')} on a PHI table`);
      }
    }
  }

  for (const [key, fn] of Object.entries(snapshot.functions)) {
    const qualifiedName = key.slice(0, key.indexOf('('));
    if (ANON_RPC_ALLOWLIST.has(qualifiedName)) continue;
    for (const role of ANON_GRANTEES) {
      if (fn.grants[role]?.includes('EXECUTE')) {
        problems.push(`${key}: ${role} has EXECUTE but is not in ANON_RPC_ALLOWLIST`);
      }
    }
  }

  return problems;
}

function scalar(value) {
  return typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : JSON.stringify(value);
}

function renderKey(key) {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(key) ? key : JSON.stringify(key);
}

function renderNode(node, depth) {
  const pad = '  '.repeat(depth);
  const lines = [];
  for (const key of Object.keys(node).sort()) {
    const value = node[key];
    if (Array.isArray(value)) {
      lines.push(`${pad}${renderKey(key)}: [${value.map(scalar).join(', ')}]`);
    } else if (value !== null && typeof value === 'object') {
      if (Object.keys(value).length === 0) {
        lines.push(`${pad}${renderKey(key)}: {}`);
      } else {
        lines.push(`${pad}${renderKey(key)}:`);
        lines.push(...renderNode(value, depth + 1));
      }
    } else {
      lines.push(`${pad}${renderKey(key)}: ${scalar(value)}`);
    }
  }
  return lines;
}

/** Renders the snapshot as deterministic YAML. Contains no timestamps or OIDs. */
export function renderSnapshot(snapshot) {
  const header = [
    '# Generated by scripts/privilege-matrix.mjs after `supabase db reset`. Do not edit by hand.',
    '# Regenerate with: npm run db:privileges:write',
    '# Any change here changes who can read or execute what. It needs security review (CODEOWNERS).',
  ];
  return [...header, ...renderNode(snapshot, 0)].join('\n') + '\n';
}

/** Lists lines present in one text but not the other, for reviewer-facing diffs. */
export function describeDifference(committed, generated) {
  const committedLines = new Set(committed.split('\n'));
  const generatedLines = new Set(generated.split('\n'));
  const removed = [...committedLines].filter((l) => !generatedLines.has(l));
  const added = [...generatedLines].filter((l) => !committedLines.has(l));
  return [...removed.map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)];
}

function collectSnapshot(databaseUrl) {
  return buildSnapshot({
    schemaUsage: query(databaseUrl, QUERIES.schemaUsage),
    tableGrants: query(databaseUrl, QUERIES.tableGrants),
    functions: query(databaseUrl, QUERIES.functions),
    defaultAcl: query(databaseUrl, QUERIES.defaultAcl),
  });
}

function main() {
  const databaseUrl =
    process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
  const mode = process.argv.includes('--write') ? 'write' : 'check';

  const snapshot = collectSnapshot(databaseUrl);

  const problems = findPrivilegeProblems(snapshot);
  if (problems.length) {
    console.error('Privilege assertions failed:\n' + problems.map((p) => `- ${p}`).join('\n'));
    process.exit(1);
  }

  const generated = renderSnapshot(snapshot);

  if (mode === 'write') {
    writeFileSync(snapshotPath, generated);
    console.log(`Wrote ${snapshotPath}`);
    return;
  }

  const committed = existsSync(snapshotPath) ? readFileSync(snapshotPath, 'utf8') : '';
  if (committed !== generated) {
    const diff = describeDifference(committed, generated);
    console.error(
      'Privilege matrix differs from supabase/privileges.snapshot.yaml.\n' +
        'If this change is intended, run `npm run db:privileges:write`, commit the snapshot,\n' +
        'and get a security reviewer to approve it.\n\n' +
        diff.join('\n'),
    );
    process.exit(1);
  }

  console.log('Privilege snapshot matches supabase/privileges.snapshot.yaml.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
