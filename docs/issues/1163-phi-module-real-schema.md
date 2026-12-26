# #1163 — PHI module against the real Supabase schema

## Problem

`lib/phi/index.ts` reads PHI through a placeholder `db.phiProfile` / `db.phiRecord` /
`db.phiPass` Prisma-style client that does not exist in the real Supabase schema.
The projections therefore cannot be served from a local database, and the
import-boundary lint rule is not yet an error, so other modules can still query
PHI columns directly.

## Approach

1. **Caller-scoped client.** Replace `db` in `lib/phi/` with an explicit
   `PhiClient` parameter (a thin wrapper over the caller's Supabase client,
   created from the request session so RLS applies). No module-level client,
   no service-role key inside `lib/phi/`.
2. **Explicit column selection.** Every query names its columns; never `select('*')`.
   Keep the existing `local/no-wildcard-phi-select` rule and extend its
   `phiTables` list to the real tables (`profiles`, `record_revisions`,
   `profile_secrets`, `health_passes`, `attestations`).
3. **Projections** (one file each under `lib/phi/projections/`, re-exported from
   `lib/phi/index.ts`):

   | Projection | Purpose | Fields | Consumers | DB role |
   | --- | --- | --- | --- | --- |
   | `emergencyEnvelope` | responder view | name, dob, blood type, allergies, critical meds, emergency contact | `app/(public)/card/[id]` | anon via RPC, RLS-scoped |
   | `exportBundle` | user data export | profile, medical, records | `app/(auth)/profile/export` | authenticated, own row |
   | `pdfData` | printable card | name, dob, blood type, allergies, conditions, meds, immunizations | `lib/pdf/accessible-card.ts` | authenticated, own row |
   | `passContent` | wallet pass payload | pass id, issued/expires, display name, blood type, allergies, verification code | `app/api/wallet/*` | authenticated, own row |
   | `chwVerificationView` | CHW verify screen | pass id, verified, display name, dob, blood type, allergies, critical meds, issued/expires | `lib/chw-protocol/workflow.ts` | authenticated CHW, RLS |

4. **Boundary validation.** Each projection validates the raw row with a small
   runtime guard and returns `null` on shape mismatch; hidden fields are never
   copied into the projection object (allow-list mapping, not spread).
5. **Attestation/expiry.** `chwVerificationView.verified` is `true` only when an
   attestation row exists, is not revoked, and `expires_at > now()`; an expired
   or unattested pass is returned with `verified: false`.
6. **Migrate callers.** `app/(auth)/profile/actions.ts`,
   `app/(auth)/profile/export/route.ts`, `lib/records/*`, `lib/pdf/*`,
   `app/api/wallet/*` switch to the projections and pass their scoped client.
7. **Lint.** Add `local/no-phi-outside-phi-module` (error) forbidding imports of
   PHI tables / `lib/phi` internals outside `lib/phi/`, and flip
   `no-wildcard-phi-select` to error for all files.

## Files

- `lib/phi/client.ts` (new) — `PhiClient` type + `createPhiClient(supabase)`.
- `lib/phi/projections/{emergency-envelope,export-bundle,pdf-data,pass-content,chw-verification-view}.ts`
- `lib/phi/index.ts` — re-exports only.
- `eslint-rules/no-phi-outside-phi-module.js` (new), `eslint.config.mjs`.
- Callers listed above.

## Order

1. `client.ts` + one projection (`pdfData`) end-to-end with its test.
2. Remaining projections + tests (each test asserts the absent fields).
3. Migrate callers, one directory at a time.
4. Lint rule + config, then fix any violations it surfaces.

## Done when

- Export, PDF and wallet pass routes return correct data from a local Supabase.
- No module outside `lib/phi/` queries a PHI column; lint fails if one does.
- Each projection has a test naming the fields that must be absent.
- RLS test: user A cannot read user B's projection.
- Expired/unattested pass is never `verified: true`.
