#!/usr/bin/env node
/**
 * restore-storage.mjs — Issue #1085
 *
 * Restores Supabase storage bucket objects from the backup manifest that sits
 * next to the database dump (`<backup-object>.storage-manifest.json`).
 *
 * Usage:
 *   node scripts/rebuild/restore-storage.mjs \
 *     --object s3://lafiya-backups/latest.dump.age [--dry-run]
 *
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

/** Manifest entries: { bucket, path, object } — one per stored object. */
export function readManifest(manifestPath) {
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('storage manifest must be an array');
  return parsed;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.object) {
    console.error('error: --object is required');
    process.exit(1);
  }
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error('error: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
    process.exit(1);
  }
  if (args.dryRun) {
    console.log(`[storage] would restore objects listed in ${args.object}.storage-manifest.json`);
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'lafiya-storage-'));
  try {
    const manifestPath = join(workDir, 'manifest.json');
    run('aws', ['s3', 'cp', `${args.object}.storage-manifest.json`, manifestPath]);
    const entries = readManifest(manifestPath);
    for (const entry of entries) {
      const local = join(workDir, 'object');
      run('aws', ['s3', 'cp', entry.object, local]);
      run('curl', [
        '-fsS',
        '-X', 'POST',
        `${supabaseUrl}/storage/v1/object/${entry.bucket}/${entry.path}`,
        '-H', `Authorization: Bearer ${serviceKey}`,
        '-H', 'x-upsert: true',
        '--data-binary', `@${local}`,
      ]);
    }
    console.log(`[storage] restored ${entries.length} objects`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
