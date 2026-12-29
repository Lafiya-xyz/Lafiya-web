#!/usr/bin/env node
/**
 * restore-database.mjs — Issue #1085
 *
 * Restores the latest encrypted pg_dump into the rebuilt Supabase project and
 * verifies the restore with the vanilla-restore checks.
 *
 * Usage:
 *   node scripts/rebuild/restore-database.mjs \
 *     --object s3://lafiya-backups/latest.dump.age [--dry-run]
 *
 * Requires BACKUP_AGE_IDENTITY and DIRECT_URL (target database) in the
 * environment.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (!token.startsWith('--')) continue;
    const key = token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${token}`);
    args[key] = value;
    i += 1;
  }
  return args;
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(' ')} exited with ${result.status}`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.object) {
    console.error('error: --object is required');
    process.exit(1);
  }
  const identity = process.env.BACKUP_AGE_IDENTITY;
  const directUrl = process.env.DIRECT_URL;
  if (!identity || !directUrl) {
    console.error('error: BACKUP_AGE_IDENTITY and DIRECT_URL must be set');
    process.exit(1);
  }
  if (args.dryRun) {
    console.log(`[database] would restore ${args.object}`);
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'lafiya-restore-'));
  try {
    const encrypted = join(workDir, 'backup.dump.age');
    const plain = join(workDir, 'backup.dump');
    run('aws', ['s3', 'cp', args.object, encrypted]);
    run('age', ['--decrypt', '--identity', identity, '--output', plain, encrypted]);
    run('pg_restore', ['--clean', '--if-exists', '--no-owner', '--dbname', directUrl, plain]);
    run('node', ['scripts/exit-strategy/verify-vanilla-restore.mjs']);
    console.log('[database] restore complete and verified');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
