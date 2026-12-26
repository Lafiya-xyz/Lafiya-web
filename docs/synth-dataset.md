# Synthetic staging dataset (issue #1051)

Staging and load tests use synthetic patients generated from privacy-safe
aggregates. Production rows are never copied into staging.

## Pipeline

1. **Aggregates** — `scripts/synth/aggregates.sql` is run by an authorised
   operator against a read-only production replica. It emits one JSON document
   of counts. Cells with fewer than 10 patients are dropped, the total is rounded
   to the nearest 100, and pairwise statistics are published only when both
   groups clear the threshold. This script reads PHI columns, so it needs a PHI
   reviewer sign-off under ADR-0003 before it is run.
2. **Generator** — `scripts/synth/generate.mjs` samples records from the
   aggregates only. It takes no patient rows as input. Output is deterministic
   for a given `--seed`.
   - `--format ndjson` writes one record per line.
   - `--format sql` writes a seed for `psql` (auth.users, identities, profiles,
     consent events, and the card-id export).
3. **Fidelity** — `scripts/synth/fidelity.mjs` compares an NDJSON set with the
   aggregates. It reports total-variation distance per categorical marginal and
   absolute differences for pairwise rates, and exits non-zero above tolerance
   (default 0.02).

## Load test

`.github/workflows/loadtest-get-emergency-card.yml` generates the 1M-row SQL set
from `tests/fixtures/synth/aggregates.json` and loads it.

That fixture is a placeholder target distribution, not production data. Replace
it with the output of `aggregates.sql` once that has been reviewed and run.

## Vocabulary

`scripts/synth/vocab.mjs` holds the names and clinical lists. The clinical lists
have not been signed off by a clinical reviewer. Get that review before relying
on them for anything beyond load and UX testing.

## Not covered

- Scan-burst timing is not modelled. It needs its own aggregate.
- Name-length distributions are not matched. Names come from the vocabulary.
- `supabase/seed_loadtest.sql` is still the hand-written seed used by
  `tests/integration/seed-loadtest.test.ts`. It should move to the generator
  once those tests are updated.
