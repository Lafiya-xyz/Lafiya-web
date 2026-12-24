#!/usr/bin/env node
/**
 * restore-secrets.mjs — Issue #1085
 *
 * Restores application secrets from the escrow bundle into the rebuilt
 * environment. The bundle is an age-encrypted JSON map of env var name → value
 * (see docs/operations/environment-rebuild.md for the escrow format).
 *
 * Usage:
 *   node scripts/rebuild/restore-secrets.mjs \
 *     --bundle ./escrow/secrets.age --environment staging [--dry-run]
 *
 * Requires BACKUP_AGE_IDENTITY (path to the age identity file) in the
 * environment. Never prints secret values.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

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

/** Decrypt the escrow bundle with age and parse it as a JSON object. */
export function decryptBundle(bundlePath, identityPath) {
  const result = spawnSync('age', ['--decrypt', '--identity', identityPath, bundlePath], {
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`age decrypt failed: ${result.stderr?.trim() || result.status}`);
  }
  const parsed = JSON.parse(result.stdout);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('escrow bundle must be a JSON object of env var name → value');
  }
  return parsed;
}

/** Push each secret into the target platform. Values are never logged. */
export function applySecrets(secrets, environment, { dryRun = false } = {}) {
  const names = Object.keys(secrets);
  if (dryRun) return names;
  for (const name of names) {
    const result = spawnSync(
      'vercel',
      ['env', 'add', name, environment, '--force'],
      { input: String(secrets[name]), encoding: 'utf8' },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`vercel env add ${name} failed: ${result.stderr?.trim() || result.status}`);
    }
  }
  return names;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.bundle || !args.environment) {
    console.error('error: --bundle and --environment are required');
    process.exit(1);
  }
  const identity = process.env.BACKUP_AGE_IDENTITY;
  if (!identity) {
    console.error('error: BACKUP_AGE_IDENTITY is not set');
    process.exit(1);
  }
  // Fail fast if the bundle is unreadable before touching the platform.
  readFileSync(args.bundle);
  const secrets = decryptBundle(args.bundle, identity);
  const names = applySecrets(secrets, args.environment, { dryRun: args.dryRun });
  console.log(`[secrets] restored ${names.length} secrets into ${args.environment}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
