# Migration authoring guide

Rules for writing a new file in `supabase/migrations/`. The lint and CI gates
listed here fail the build when a rule is broken.

## Filenames and ordering

- Name files `<14-digit UTC timestamp>_<lower_snake_case>.sql`.
- Versions must be unique and strictly increasing (`npm run migration:lint`).

## Grants and privileges

Every `grant` or `revoke` is part of the database's security posture, not just
the feature that adds it.

- Start from least privilege. A new table gets `revoke all ... from anon, authenticated, public`
  unless a reviewed reason says otherwise. Supabase default privileges grant
  broad access to new objects in `public`, so an explicit revoke is usually needed.
- Never grant to `anon` on PHI tables. Projections that anon needs go through a
  reviewed RPC instead.
- Do not add `execute` to `anon` for a new RPC without review. The RPC allowlist
  lives in `scripts/privilege-matrix.mjs` (`ANON_RPC_ALLOWLIST`).
- Give `SECURITY DEFINER` functions `set search_path = ''`.

### Privilege snapshot gate

`supabase/privileges.snapshot.yaml` records every role × object × privilege in
the `public` schema after `supabase db reset`. CI runs `npm run db:privileges`
and fails if the snapshot is stale or if anon violates an invariant (anon
privileges on PHI tables, or EXECUTE on a non-allowlisted RPC).

When your migration changes a grant:

1. Run `npx supabase db reset`.
2. Run `npm run db:privileges:update`.
3. Review the diff in `supabase/privileges.snapshot.yaml`. Every changed line is a
   privilege change that a security reviewer must approve. CODEOWNERS routes that
   file to the security review team.
4. Commit the snapshot with the migration.

The snapshot is sorted and deterministic, so a diff only shows real changes.
Re-running `db:privileges:update` on an unchanged schema produces no diff.
