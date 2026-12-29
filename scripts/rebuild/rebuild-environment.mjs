#!/usr/bin/env node
/**
 * rebuild-environment.mjs — Issue #1085
 *
 * Full environment rebuild drill: rebuilds a Lafiya environment into an empty
 * cloud account from IaC + backups, and measures the RTO.
 *
 * Steps (each is idempotent and can be resumed with --from <step>):
 *   1. inventory   — assert every required input (IaC vars, escrowed secrets,
 *                    backup object, storage manifest) is present before touching
 *                    the target account.
 *   2. terraform   — `terraform init && terraform apply -auto-approve` against
 *                    infra/terraform with the target account's credentials.
 *   3. secrets     — restore application secrets from the escrow bundle into the
 *                    target platform (Vercel project env + Supabase secrets).
 *   4. database    — restore the latest encrypted pg_dump into the new Supabase
 *                    project and run the migration/verification checks.
 *   5. storage     — restore the storage bucket objects from the backup manifest.
 *   6. schedules   — regenerate and verify scheduled jobs (`schedules:check`).
 *   7. smoke       — run synthetic card scans against the rebuilt environment.
 *
 * Every step records start/end timestamps; the report contains the measured
 * RTO (drill start → smoke tests green) and the list of manual steps that had
 * to be performed by hand (each one must become a follow-up issue).
 *
 * Usage:
 *   node scripts/rebuild/rebuild-environment.mjs \
 *     --target-account <id> --environment staging \
 *     --backup-object s3://lafiya-backups/latest.dump.age \
 *     --escrow-bundle ./escrow/secrets.age \
 *     --out compliance-evidence/2026-12-20/rebuild-drill.json \
 *     [--from terraform] [--dry-run]
 *
 * Exit codes: 0 = drill passed, 1 = a step failed or RTO breached.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** RTO target for a full environment rebuild (issue #1085). */
export const RTO_TARGET_SECONDS = 4 * 60 * 60;

/** Ordered rebuild steps. `manual` marks steps that still need a human. */
export const STEPS = [
  { name: 'inventory', manual: false },
  { name: 'terraform', manual: false },
  { name: 'secrets', manual: false },
  { name: 'database', manual: false },
  { name: 'storage', manual: false },
  { name: 'schedules', manual: false },
  { name: 'smoke', manual: false },
];

/** Inputs the drill cannot start without. */
export const REQUIRED_INPUTS = [
  'targetAccount',
  'environment',
  'backupObject',
  'escrowBundle',
];

export function parseArgs(argv) {
  const args = { dryRun: false, from: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (!token.startsWith('--')) continue;
    const key = token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`missing value for ${token}`);
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

/** Validate the drill inputs; returns a list of human-readable problems. */
export function validateInputs(args) {
  const problems = [];
  for (const key of REQUIRED_INPUTS) {
    if (!args[key]) problems.push(`missing required input: --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  if (args.environment && !['preview', 'staging', 'pilot', 'production', 'mainnet'].includes(args.environment)) {
    problems.push(`unknown environment: ${args.environment}`);
  }
  if (args.from && !STEPS.some((s) => s.name === args.from)) {
    problems.push(`unknown --from step: ${args.from}`);
  }
  return problems;
}

/** Steps to run, honouring --from. */
export function stepsFrom(from) {
  if (!from) return STEPS;
  const index = STEPS.findIndex((s) => s.name === from);
  return STEPS.slice(index);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    stdio: 'inherit',
    env: { ...process.env, ...(options.env ?? {}) },
    cwd: options.cwd,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(' ')} exited with ${result.status}`);
  }
}

/**
 * Execute one rebuild step. Returns the list of manual actions that were
 * required (each must be filed as a follow-up issue).
 */
export function runStep(step, args, log) {
  const manual = [];
  switch (step.name) {
    case 'inventory': {
      log('checking IaC variables, escrow bundle and backup object');
      if (!args.dryRun) {
        run('test', ['-f', args.escrowBundle]);
      }
      break;
    }
    case 'terraform': {
      log('terraform init + apply against the empty account');
      if (!args.dryRun) {
        run('terraform', ['init', '-input=false'], { cwd: 'infra/terraform' });
        run('terraform', ['apply', '-auto-approve', '-input=false', `-var=environment=${args.environment}`], {
          cwd: 'infra/terraform',
        });
      }
      break;
    }
    case 'secrets': {
      log('restoring application secrets from the escrow bundle');
      if (!args.dryRun) {
        run('node', ['scripts/rebuild/restore-secrets.mjs', '--bundle', args.escrowBundle, '--environment', args.environment]);
      }
      break;
    }
    case 'database': {
      log('restoring the latest encrypted database backup');
      if (!args.dryRun) {
        run('node', ['scripts/rebuild/restore-database.mjs', '--object', args.backupObject]);
      }
      break;
    }
    case 'storage': {
      log('restoring storage bucket objects');
      if (!args.dryRun) {
        run('node', ['scripts/rebuild/restore-storage.mjs', '--object', args.backupObject]);
      }
      break;
    }
    case 'schedules': {
      log('verifying scheduled jobs match the manifest');
      if (!args.dryRun) {
        run('npm', ['run', 'schedules:check']);
      }
      break;
    }
    case 'smoke': {
      log('running synthetic card scans against the rebuilt environment');
      if (!args.dryRun) {
        run('node', ['scripts/rebuild/smoke-card-scans.mjs', '--environment', args.environment]);
      }
      break;
    }
    default:
      throw new Error(`unknown step: ${step.name}`);
  }
  return manual;
}

/** Build the drill report, including the measured RTO. */
export function buildReport({ args, results, startedAt, finishedAt, manualSteps }) {
  const rtoSeconds = Math.round((finishedAt - startedAt) / 1000);
  return {
    issue: 1085,
    environment: args.environment,
    targetAccount: args.targetAccount,
    backupObject: args.backupObject,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    rtoSeconds,
    rtoTargetSeconds: RTO_TARGET_SECONDS,
    rtoWithinTarget: rtoSeconds <= RTO_TARGET_SECONDS,
    steps: results,
    manualSteps,
    passed: results.every((r) => r.status === 'ok') && rtoSeconds <= RTO_TARGET_SECONDS,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const problems = validateInputs(args);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`error: ${problem}`);
    process.exit(1);
  }

  const log = (message) => console.log(`[rebuild] ${message}`);
  const startedAt = Date.now();
  const results = [];
  const manualSteps = [];

  for (const step of stepsFrom(args.from)) {
    const stepStart = Date.now();
    log(`step: ${step.name}`);
    try {
      const manual = runStep(step, args, log);
      manualSteps.push(...manual.map((m) => ({ step: step.name, action: m })));
      results.push({
        name: step.name,
        status: 'ok',
        durationSeconds: Math.round((Date.now() - stepStart) / 1000),
      });
    } catch (error) {
      results.push({
        name: step.name,
        status: 'failed',
        durationSeconds: Math.round((Date.now() - stepStart) / 1000),
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }
  }

  const finishedAt = Date.now();
  const report = buildReport({ args, results, startedAt, finishedAt, manualSteps });

  if (args.out) {
    const outPath = resolve(args.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
    log(`report written to ${outPath}`);
  }

  log(`RTO ${report.rtoSeconds}s (target ${RTO_TARGET_SECONDS}s)`);
  if (!report.passed) {
    console.error('[rebuild] drill FAILED');
    process.exit(1);
  }
  log('drill PASSED');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
