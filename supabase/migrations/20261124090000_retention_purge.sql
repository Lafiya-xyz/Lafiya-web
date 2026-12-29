-- Issue #1045: retention purge support.
--
-- compliance/retention.yaml declares how long each table keeps data. The
-- generic purge job (lib/jobs/retention-purge.ts) deletes expired rows for the
-- tables whose rule uses mechanism purge_job, one bounded batch per call, and
-- honors the legal-hold register below.

create table if not exists public.legal_holds (
  id uuid primary key default gen_random_uuid(),
  table_name text not null,
  subject_key uuid not null,
  reason text not null,
  placed_at timestamptz not null default now(),
  released_at timestamptz
);

comment on table public.legal_holds is
  'Register of legal holds (Issue #1045). While released_at is null, rows of table_name owned by subject_key are exempt from retention purges. Service-role only: RLS is enabled with no policies.';

create index if not exists legal_holds_active_idx
  on public.legal_holds (table_name, subject_key)
  where released_at is null;

alter table public.legal_holds enable row level security;

-- Deletes up to p_batch_size rows from public.<p_table> whose p_age_column is
-- older than p_cutoff, skipping rows whose p_key_column value is under an active
-- legal hold for that table. Returns the number of rows deleted.
--
-- Idempotent: re-running with the same arguments deletes only what is still
-- expired, so a retried or overlapping run never double-counts. Bounded: one
-- DELETE per call, capped with a ctid subselect (the same lock-friendly pattern
-- as purge_expired_limits in 20260929210000_rate_and_frequency_limits_gc.sql).
create or replace function public.retention_purge_batch(
  p_table text,
  p_key_column text,
  p_age_column text,
  p_cutoff timestamptz,
  p_batch_size integer
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer;
begin
  if p_batch_size < 1 or p_batch_size > 10000 then
    raise exception 'retention batch size must be between 1 and 10000';
  end if;

  if to_regclass(format('public.%I', p_table)) is null then
    raise exception 'unknown table public.%', p_table;
  end if;

  execute format(
    'delete from public.%1$I
      where ctid in (
        select t.ctid
        from public.%1$I t
        where t.%2$I < $1
          and not exists (
            select 1
            from public.legal_holds h
            where h.table_name = $2
              and h.released_at is null
              and h.subject_key::text = t.%3$I::text
          )
        limit $3
      )',
    p_table,
    p_age_column,
    p_key_column
  )
  using p_cutoff, p_table, p_batch_size;

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

comment on function public.retention_purge_batch(text, text, text, timestamptz, integer) is
  'Batched retention purge for one table (Issue #1045). Called only by the retention-purge job with service-role credentials; the caller must pass only tables named by purge_job rules in compliance/retention.yaml.';

revoke all on function public.retention_purge_batch(text, text, text, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.retention_purge_batch(text, text, text, timestamptz, integer) to service_role;
