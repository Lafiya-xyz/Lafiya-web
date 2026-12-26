# Guardian / dependant authorization invariants

Issue #1035. The guardian model combines delegation (`guardianships`), consent
assurance (`guardian_consents`), age-of-majority handover (`lib/account/guardianHandover.ts`)
and account merge (`merge_patient_accounts`). Each feature has its own checks;
this document states the global invariants they must satisfy together.

Organization-level (CHW) authorization is out of scope.

## Invariants

| ID | Invariant | Enforced by | Verified by |
| --- | --- | --- | --- |
| G1 | `access(g, d) ⇒ active delegation(g, d)`: a guardian can act on a dependant only while `guardianships.revoked_at is null`. | `can_manage_profile()` and the RPCs that call it (`supabase/migrations/20260930000002_delegated_caregiver_model.sql`). | DB integration (pending, see below). |
| G2 | Once handover has started (`state ≠ not_eligible`), the guardian never holds `full` access. | `transitionHandover` (`lib/account/guardianHandover.ts`). | `tests/property/guardian-invariants.test.ts` |
| G3 | Handover terminal states (`claimed`, `declined`, `timed_out`) are absorbing, and no state returns to `not_eligible`. | `transitionHandover`. | `tests/property/guardian-invariants.test.ts` |
| G4 | Guardian access never widens across any handover transition (`full` ≥ `read_only` ≥ `none`, non-increasing). | `transitionHandover`. | `tests/property/guardian-invariants.test.ts` |
| G5 | Handover starts only once the dependant has reached majority in the policy time zone. | `hasReachedMajority` gate in `transitionHandover`. | `tests/property/guardian-invariants.test.ts` |
| G6 | The handover consent ledger is append-only: each transition extends the prior ledger by at most one record, and the newest record matches the resulting access. | `transitionHandover` (`record`). | `tests/property/guardian-invariants.test.ts` |
| G7 | A declined or timed-out handover leaves the guardian with `none` access. | `transitionHandover`. | `tests/property/guardian-invariants.test.ts` |
| G8 | Revoking a guardianship makes that dependant's public card private. | Trigger `guardianships_reconfirm_consent` (`20261123120000_guardian_consent_assurance.sql`). | DB integration (pending). |
| G9 | A merge creates or re-points no guardianship, so it never grants a guardian access to a dependant they did not already manage. | `merge_patient_accounts` writes no `guardianships` or `dependants` rows (checked by reading the migration). | DB integration (pending). |
| G10 | Guardian consent assurance cannot decrease without an audit event. `verified` is terminal, and every status change writes `guardian_audit_log`. | `verify_guardian_consent` only moves `pending` rows and always audits (checked by reading the migration). | DB integration (pending). |

## Testing approach

- **Pure layer (G2–G7):** `tests/property/guardian-invariants.test.ts` generates
  random operation sequences (tick, claim, decline) with a seeded PRNG and checks
  every invariant after each step. The run count comes from
  `GUARDIAN_PROPERTY_RUNS` (default 1000). The test asserts that the generator
  reaches every state, and a deliberately broken transition must be caught, so
  the property cannot pass vacuously.
- **Database layer (G1, G8–G10):** the target is a model-based sequence test that
  drives create dependant, invite co-guardian, revoke, hand over, merge and delete
  through the real Server Actions and RLS, then asserts the invariants with direct
  SQL as the service role. It is not implemented yet. It needs a local Supabase
  stack (`npm run db:start`) and a `tests/integration/global-setup.ts`, which the
  integration config already references but which is missing from the repo.

## Open observations

- **Merge leaves the merged-away account's guardianships active.**
  `merge_patient_accounts` deletes the loser's `profiles` row and its blocking
  keys, but not its `auth.users` row or its `guardianships`/`dependants` rows.
  The loser account can therefore still act as guardian of its dependants after
  the merge. This does not break G1 or G9 (no access is granted to an unrelated
  dependant), but it probably should not survive a merge.
  Minimal reproduction (to run once the DB suite exists): create accounts A and
  B that share a blocking key; B creates dependant D; merge with survivor A; then
  as B call `can_manage_profile(D)`. It returns `true`. Expected: `false`.
  Not fixed here. The fix is a migration and needs a payouts/identity reviewer.
