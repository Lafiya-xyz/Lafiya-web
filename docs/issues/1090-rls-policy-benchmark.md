# #1090 RLS policy benchmark at 10M-row scale

## Built
- `scripts/rls-benchmark.mjs` — loads deterministic synthetic rows at a chosen
  scale, runs a per-role query suite under `EXPLAIN (ANALYZE, BUFFERS)`, writes
  a JSON report to `bench/rls-policy/results/`, and detects regressions against
  `scripts/rls-benchmark-baseline.json` (seq-scan, execution time, cost).

## Remaining
1. **Nightly CI job** — add a scheduled workflow (`.github/workflows/rls-benchmark.yml`)
   that spins up a throwaway Postgres/Supabase stack, runs
   `node scripts/rls-benchmark.mjs --rows=10000000`, and uploads the report
   artifact. Done when the job runs nightly and publishes the artifact.
2. **Baseline seed** — run `--rows=10000000 --update-baseline` once against a
   clean stack and commit `scripts/rls-benchmark-baseline.json`.
3. **Hot-spot fixes** — if any role query reports `SEQ SCAN` at 10M rows, add
   the missing index in a new migration under `supabase/migrations/` and add a
   pgTAP test. Done when every suite entry uses an index scan at 10M rows.
