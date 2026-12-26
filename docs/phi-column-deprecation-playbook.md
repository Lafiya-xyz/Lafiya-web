# PHI column deprecation playbook

Data minimization is a legal duty: a PHI column that is still collected and
stored but read by nothing is pure liability. This playbook removes such a
column safely. It is driven by the unread-column report from
`scripts/check-phi-column-readers.mjs` (issue #1044), which runs on every pull
request and weekly in `.github/workflows/phi-column-readers.yml`.

Any change here touches PHI, so it needs a **PHI reviewer** (see
`CONTRIBUTING.md` / `AGENTS.md`, review rules).

## 1. Confirm the column is unread

```sh
npm run phi:readers                       # or: node scripts/check-phi-column-readers.mjs
```

A column is a candidate only when the report marks it `UNREAD`. Before
acting, also check:

- no projection in `lib/phi/` reads it (the `row.<prop>` reads in
  `lib/phi/index.ts`);
- no SQL function selects it, including functions called from other
  functions and triggers (`grep -n "<alias>.<column>" supabase/migrations/`);
- no app code outside `lib/phi/` reads it through the Supabase client
  (`grep -rn "<column>" app lib components`). The report does not cover
  these, so a hit here means the column is still in use.

If a reader exists, the column is not a candidate. Stop here.

## 2. Stop writing

Ship a release that no longer writes the column:

- remove it from every insert/update path (`app/`, `lib/`, server actions);
- remove it from `ProfileRow` in `lib/supabase/types.ts` and from the
  classification lists in `tests/integration/profiles-column-contract.test.ts`;
- update `docs/profile-field-visibility.md` and `docs/data-export-schema.md`
  if the column was listed there.

Keep the column in the database. Old app versions may still write it during
the rollout.

## 3. Backfill null

Expand/contract migration, in its own file under `supabase/migrations/`:

```sql
-- Stop-gap: wipe the stored values once no deployed build writes them.
update public.profiles set <column> = null where <column> is not null;
```

Run it only after the write-stopping release has been live long enough for
old clients to drain (the rollout window agreed with the PHI reviewer). The
backfill must be idempotent, so it can be re-run safely.

## 4. Drop

A later migration, after the backfill has been verified in production:

```sql
alter table public.profiles drop column if exists <column>;
```

Before merging this step:

- check that no `supabase/migrations/` function still references the column,
  so `create or replace function` bodies still compile;
- `npm run migration:lint` and `npm run types:verify` pass;
- remove the column's entry from `scripts/phi-column-catalogue.json` in the
  same change, so the report stops tracking it.

## 5. Record the decision

- Note the removal in the PR description and in the changelog for the PHI
  reviewer.
- If the data was held for a legal or retention reason, record that before
  step 3 rather than leaving the column in place.

## Keeping a column on purpose

Some unread columns are kept deliberately (for example, a column a planned
feature will read). Add an allowlist entry to
`scripts/phi-column-catalogue.json`:

```json
{
  "column": "<column>",
  "justification": "Read by <feature>, tracked in <issue>",
  "expires": "YYYY-MM-DD"
}
```

An entry without `justification` or `expires` fails the check. An expired
entry is reported again, so the decision has to be renewed or the column
removed.
