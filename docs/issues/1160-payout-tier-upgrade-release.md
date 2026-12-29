# #1160 — Stop counting held obligations twice on CHW tier upgrade

## Problem
When a CHW tier upgrade releases `held` payout obligations, the release path
counts the row under evaluation in the committed total, so the obligation is
double-counted against the cap and the 20 USDC example is never released.

## Approach
1. **Single cap-check helper** (`lib/payouts/cap.ts`): one pure function
   `fitsCap({ committed, reserved, waiting, candidate, cap })` used by both
   obligation creation and release. `committed` excludes the row under
   evaluation; `reserved` (held) and `waiting` (pending) are tracked separately.
2. **Release ordering**: release held rows oldest-first (`created_at asc, id`).
   Stop at the first row that does not fit — later, smaller rows do **not**
   pass it (documented FIFO policy; keeps release deterministic and auditable).
3. **Advisory lock**: take `pg_advisory_xact_lock(hashtext('payout_cap:' || chw_id))`
   in the release RPC so concurrent creation and release serialize and never
   exceed the cap.
4. **Downgrade**: release path is a no-op unless the new tier is strictly
   higher than the old tier.
5. **Rollover**: re-evaluate held rows at the start of a new UTC day and UTC
   month (cron + on-read check keyed by `date_trunc('day'|'month', now() at time zone 'UTC')`).
6. **Usage parity**: the usage figure shown to the worker is produced by the
   same helper/query the cap check uses.

## Files
- `lib/payouts/cap.ts` — pure cap math + FIFO release selection.
- `supabase/migrations/<ts>_payout_tier_release.sql` — release RPC with
  advisory lock, rollover re-evaluation, downgrade no-op.
- `lib/supabase/types.ts` — hand-update types for any new columns/RPCs.
- Tests for cap helper, release ordering, concurrency, downgrade, rollover.

## Done when
- 20 USDC example releases on upgrade to `verified`.
- Held rows release oldest-first, stop at first non-fitting row.
- Concurrent create/release never exceed cap.
- Downgrade releases nothing.
- Held rows reconsidered on UTC day/month rollover; displayed usage == check usage.
