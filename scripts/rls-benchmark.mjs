#!/usr/bin/env node
// RLS policy cost benchmark (issue #1090).
//
// Loads synthetic rows into the RLS-protected tables at a chosen scale, runs a
// per-role query suite under EXPLAIN (ANALYZE, BUFFERS), and compares the
// resulting plan shapes + timings against a committed baseline.
//
//   node scripts/rls-benchmark.mjs --rows=1000000
//   node scripts/rls-benchmark.mjs --rows=10000000 --update-baseline
//
// Exit codes: 0 — no regression, 1 — regression detected, 2 — usage/setup error.
//
// The benchmark is destructive: it truncates the synthetic tables in the target
// database. Point BENCH_DB_URL at a throwaway database, never production.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const DB_URL =
  process.env.BENCH_DB_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const BASELINE = "scripts/rls-benchmark-baseline.json";
const REPORT_DIR = "bench/rls-policy/results";
const TIME_TOLERANCE = 1.5; // 50% slower than baseline is a regression
const COST_TOLERANCE = 1.5;

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const flag = (name) => process.argv.includes(name);

const rows = Number(arg("--rows") ?? 1_000_000);
if (!Number.isFinite(rows) || rows < 1) {
  console.error("--rows must be a positive integer");
  process.exit(2);
}

const psql = (sql) =>
  execFileSync("psql", [DB_URL, "-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();

// ---------------------------------------------------------------------------
// Synthetic data. Deterministic so runs are comparable: user ids are derived
// from generate_series so the same row count always yields the same keys.
// ---------------------------------------------------------------------------
const SAMPLE_USER = "00000000-0000-4000-8000-000000000001";

function loadSyntheticData() {
  psql(`
    truncate public.profiles, public.consent_logs, public.card_access_events,
             public.dependants, public.reattestation_requests cascade;

    insert into public.profiles (user_id, name, card_public_id)
    select ('00000000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
           'Synthetic ' || g,
           ('10000000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid
    from generate_series(1, ${rows}) g;

    insert into public.consent_logs (user_id, policy_version, granted)
    select ('00000000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
           'v1', true
    from generate_series(1, ${rows}) g;

    insert into public.card_access_events (user_id, card_public_id, observed_at)
    select ('00000000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
           ('10000000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
           now() - (g || ' seconds')::interval
    from generate_series(1, ${rows}) g;

    analyze public.profiles;
    analyze public.consent_logs;
    analyze public.card_access_events;
  `);
}

// ---------------------------------------------------------------------------
// Per-role query suite. Each entry runs as a role with a fixed auth.uid() so
// the RLS predicate is exercised exactly as it is in production.
// ---------------------------------------------------------------------------
const SUITE = [
  {
    name: "authenticated_profile_read",
    role: "authenticated",
    sql: `select * from public.profiles where user_id = '${SAMPLE_USER}'`,
  },
  {
    name: "authenticated_profile_list",
    role: "authenticated",
    sql: `select user_id from public.profiles order by user_id limit 50`,
  },
  {
    name: "authenticated_consent_read",
    role: "authenticated",
    sql: `select * from public.consent_logs where user_id = '${SAMPLE_USER}'`,
  },
  {
    name: "authenticated_access_events",
    role: "authenticated",
    sql: `select * from public.card_access_events where user_id = '${SAMPLE_USER}' order by observed_at desc limit 50`,
  },
  {
    name: "anon_profile_read",
    role: "anon",
    sql: `select * from public.profiles where user_id = '${SAMPLE_USER}'`,
  },
];

function runQuery(entry) {
  const wrapped = `
    begin;
    set local role ${entry.role};
    select set_config('request.jwt.claim.sub', '${SAMPLE_USER}', true);
    explain (analyze, buffers, format json) ${entry.sql};
    rollback;
  `;
  const out = psql(wrapped);
  const jsonLine = out.split("\n").find((l) => l.trim().startsWith("["));
  const [plan] = JSON.parse(jsonLine);
  const nodes = [];
  const walk = (n) => {
    nodes.push(n["Node Type"]);
    (n.Plans ?? []).forEach(walk);
  };
  walk(plan.Plan);
  return {
    planShape: nodes.join(" > "),
    seqScan: nodes.includes("Seq Scan"),
    indexScan: nodes.some((n) => n.includes("Index") || n.includes("Bitmap")),
    executionMs: plan["Execution Time"],
    totalCost: plan.Plan["Total Cost"],
  };
}

// ---------------------------------------------------------------------------
// Baseline comparison.
// ---------------------------------------------------------------------------
const baseline = existsSync(BASELINE)
  ? JSON.parse(readFileSync(BASELINE, "utf8"))
  : {};

const results = {};
const regressions = [];

for (const entry of SUITE) {
  const r = runQuery(entry);
  results[entry.name] = r;
  const base = baseline[entry.name];
  if (!base) continue;
  if (r.seqScan && !base.seqScan) {
    regressions.push(`${entry.name}: sequential scan where baseline used an index`);
  }
  if (r.executionMs > base.executionMs * TIME_TOLERANCE) {
    regressions.push(
      `${entry.name}: ${r.executionMs.toFixed(2)}ms vs baseline ${base.executionMs.toFixed(2)}ms`,
    );
  }
  if (r.totalCost > base.totalCost * COST_TOLERANCE) {
    regressions.push(
      `${entry.name}: cost ${r.totalCost} vs baseline ${base.totalCost}`,
    );
  }
}

if (flag("--update-baseline")) {
  writeFileSync(BASELINE, JSON.stringify(results, null, 2) + "\n");
}

mkdirSync(REPORT_DIR, { recursive: true });
const stamp = new Date().toISOString().slice(0, 10);
const reportPath = `${REPORT_DIR}/${stamp}-${rows}.json`;
writeFileSync(
  reportPath,
  JSON.stringify({ rows, generatedAt: new Date().toISOString(), results, regressions }, null, 2) + "\n",
);

console.log(`RLS benchmark @ ${rows} rows → ${reportPath}`);
for (const [name, r] of Object.entries(results)) {
  console.log(
    `  ${name}: ${r.executionMs.toFixed(2)}ms cost=${r.totalCost} ${r.seqScan ? "SEQ SCAN" : "index"}`,
  );
}
if (regressions.length) {
  console.error("Regressions detected:\n" + regressions.map((l) => `  - ${l}`).join("\n"));
  process.exit(1);
}
