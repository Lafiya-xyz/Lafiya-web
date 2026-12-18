-- Migration: accounting periods with locked periods and reversing entries only
-- Issue: #1067 [Payouts] Accounting period close with locked periods and reversing entries only
--
-- Introduces `accounting_periods` with an `open -> closing -> closed` state machine and
-- enforces immutability of ledger rows dated within closed periods via triggers.

begin;

-- ---------------------------------------------------------------------------
-- 1. accounting_periods
-- ---------------------------------------------------------------------------

create table if not exists public.accounting_periods (
  id uuid primary key default gen_random_uuid(),
  -- Periods are identified by their inclusive [starts_at, ends_at] date range.
  starts_at date not null,
  ends_at date not null,
  status text not null default 'open',
  -- Set when the period transitions to `closing`.
  closing_started_at timestamptz,
  closing_started_by uuid,
  -- Set when the period transitions to `closed`.
  closed_at timestamptz,
  closed_by uuid,
  -- Signed report produced at close time; used to prove byte-identical regeneration.
  report_id uuid,
  report_signature text,
  report_sha256 text,
  -- Acknowledgement of unreconciled breaks required before closing.
  unreconciled_breaks_acknowledged boolean not null default false,
  unreconciled_breaks_acknowledged_at timestamptz,
  unreconciled_breaks_acknowledged_by uuid,
  unreconciled_breaks_acknowledgement_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint accounting_periods_status_check
    check (status in ('open', 'closing', 'closed')),
  constraint accounting_periods_range_check
    check (ends_at >= starts_at),
  constraint accounting_periods_closed_fields_check
    check (
      status <> 'closed'
      or (closed_at is not null and report_signature is not null and report_sha256 is not null)
    )
);

comment on table public.accounting_periods is
  'Accounting periods for payout ledger reporting. Once closed, ledger rows dated within the period are immutable.';

-- No overlapping periods.
create extension if not exists btree_gist;

alter table public.accounting_periods
  add constraint accounting_periods_no_overlap
  exclude using gist (daterange(starts_at, ends_at, '[]') with &&);

create index if not exists accounting_periods_status_idx
  on public.accounting_periods (status);

create index if not exists accounting_periods_range_idx
  on public.accounting_periods using gist (daterange(starts_at, ends_at, '[]'));

-- ---------------------------------------------------------------------------
-- 2. State machine + updated_at maintenance
-- ---------------------------------------------------------------------------

create or replace function public.accounting_periods_enforce_state_machine()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();

  if tg_op = 'INSERT' then
    if new.status not in ('open', 'closing') then
      raise exception 'accounting period must be created as open or closing (got %)', new.status
        using errcode = 'check_violation';
    end if;
    if new.status = 'closing' and new.closing_started_at is null then
      new.closing_started_at := now();
    end if;
    return new;
  end if;

  -- UPDATE: only forward transitions are allowed.
  if new.status is distinct from old.status then
    if old.status = 'open' and new.status = 'closing' then
      new.closing_started_at := coalesce(new.closing_started_at, now());
    elsif old.status = 'closing' and new.status = 'closed' then
      new.closed_at := coalesce(new.closed_at, now());
    else
      raise exception 'invalid accounting period transition: % -> %', old.status, new.status
        using errcode = 'check_violation';
    end if;
  end if;

  -- A closed period is terminal: no further mutation of its identity or status.
  if old.status = 'closed' then
    if new.status <> 'closed'
       or new.starts_at <> old.starts_at
       or new.ends_at <> old.ends_at
       or new.closed_at is distinct from old.closed_at
       or new.closed_by is distinct from old.closed_by
       or new.report_signature is distinct from old.report_signature
       or new.report_sha256 is distinct from old.report_sha256
       or new.report_id is distinct from old.report_id then
      raise exception 'accounting period % is closed and immutable', old.id
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists accounting_periods_state_machine on public.accounting_periods;
create trigger accounting_periods_state_machine
  before insert or update on public.accounting_periods
  for each row
  execute function public.accounting_periods_enforce_state_machine();

-- Closed periods cannot be deleted.
create or replace function public.accounting_periods_prevent_delete()
returns trigger
language plpgsql
as $$
begin
  if old.status = 'closed' then
    raise exception 'accounting period % is closed and cannot be deleted', old.id
      using errcode = 'check_violation';
  end if;
  return old;
end;
$$;

drop trigger if exists accounting_periods_prevent_delete on public.accounting_periods;
create trigger accounting_periods_prevent_delete
  before delete on public.accounting_periods
  for each row
  execute function public.accounting_periods_prevent_delete();

-- ---------------------------------------------------------------------------
-- 3. Ledger immutability for closed periods
-- ---------------------------------------------------------------------------

-- Returns the closed accounting period covering `p_date`, if any.
create or replace function public.closed_accounting_period_for(p_date date)
returns uuid
language sql
stable
as $$
  select ap.id
  from public.accounting_periods ap
  where ap.status = 'closed'
    and p_date between ap.starts_at and ap.ends_at
  limit 1;
$$;

-- Rejects inserts, updates and deletes of ledger rows dated within a closed period.
-- `tg_argv[0]` is the ledger table name (for error messages); `tg_argv[1]` is the
-- date column holding the entry's accounting date.
create or replace function public.enforce_closed_period_immutability()
returns trigger
language plpgsql
as $$
declare
  v_table text := coalesce(tg_argv[0], tg_table_name);
  v_date_column text := coalesce(tg_argv[1], 'entry_date');
  v_old_date date;
  v_new_date date;
  v_period uuid;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    v_old_date := (to_jsonb(old) ->> v_date_column)::date;
    v_period := public.closed_accounting_period_for(v_old_date);
    if v_period is not null then
      raise exception 'ledger row in % dated % belongs to closed accounting period %; post a reversing entry instead',
        v_table, v_old_date, v_period
        using errcode = 'check_violation';
    end if;
  end if;

  if tg_op in ('INSERT', 'UPDATE') then
    v_new_date := (to_jsonb(new) ->> v_date_column)::date;
    v_period := public.closed_accounting_period_for(v_new_date);
    if v_period is not null then
      raise exception 'ledger row in % dated % belongs to closed accounting period %; post a reversing entry instead',
        v_table, v_new_date, v_period
        using errcode = 'check_violation';
    end if;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

-- Attach the immutability trigger to every ledger table that exists.
-- The payout ledger tables carry an accounting date column named `entry_date`.
do $$
declare
  v_table text;
  v_ledger_tables text[] := array[
    'payout_ledger_entries',
    'payout_ledger_lines',
    'ledger_entries',
    'ledger_lines'
  ];
begin
  foreach v_table in array v_ledger_tables loop
    if exists (
      select 1
      from information_schema.tables
      where table_schema = 'public'
        and table_name = v_table
    ) and exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = v_table
        and column_name = 'entry_date'
    ) then
      execute format(
        'drop trigger if exists enforce_closed_period_immutability on public.%I',
        v_table
      );
      execute format(
        'create trigger enforce_closed_period_immutability
           before insert or update or delete on public.%I
           for each row
           execute function public.enforce_closed_period_immutability(%L, %L)',
        v_table, v_table, 'entry_date'
      );
    end if;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Grants: service-role only
-- ---------------------------------------------------------------------------

alter table public.accounting_periods enable row level security;

revoke all on table public.accounting_periods from public;
revoke all on table public.accounting_periods from anon;
revoke all on table public.accounting_periods from authenticated;

grant select, insert, update, delete on table public.accounting_periods to service_role;

revoke all on function public.closed_accounting_period_for(date) from public;
revoke all on function public.closed_accounting_period_for(date) from anon;
revoke all on function public.closed_accounting_period_for(date) from authenticated;
grant execute on function public.closed_accounting_period_for(date) to service_role;

revoke all on function public.accounting_periods_enforce_state_machine() from public;
revoke all on function public.accounting_periods_prevent_delete() from public;
revoke all on function public.enforce_closed_period_immutability() from public;

-- Service role bypasses RLS; no policies are defined so anon/authenticated have no access.

commit;

-- ---------------------------------------------------------------------------
-- 5. pgTAP tests
-- ---------------------------------------------------------------------------

begin;

select plan(9);

-- Schema assertions.
select has_table('public', 'accounting_periods', 'accounting_periods table exists');
select has_column('public', 'accounting_periods', 'status', 'accounting_periods.status exists');
select col_has_check('public', 'accounting_periods', 'status', 'status has a check constraint');

-- Seed an open period and a closed period.
insert into public.accounting_periods (id, starts_at, ends_at, status)
values
  ('11111111-1111-1111-1111-111111111111', '2026-01-01', '2026-01-31', 'open'),
  ('22222222-2222-2222-2222-222222222222', '2026-02-01', '2026-02-28', 'open');

-- Close the February period via the state machine.
update public.accounting_periods
   set status = 'closing'
 where id = '22222222-2222-2222-2222-222222222222';

update public.accounting_periods
   set status = 'closed',
       closed_at = now(),
       report_signature = 'test-signature',
       report_sha256 = repeat('a', 64)
 where id = '22222222-2222-2222-2222-222222222222';

select is(
  (select status from public.accounting_periods where id = '22222222-2222-2222-2222-222222222222'),
  'closed',
  'period transitions open -> closing -> closed'
);

-- Invalid transition: closed -> open must fail.
select throws_ok(
  $$ update public.accounting_periods
        set status = 'open'
      where id = '22222222-2222-2222-2222-222222222222' $$,
  'check_violation',
  null,
  'closed period cannot be reopened'
);

-- Closed period cannot be deleted.
select throws_ok(
  $$ delete from public.accounting_periods
      where id = '22222222-2222-2222-2222-222222222222' $$,
  'check_violation',
  null,
  'closed period cannot be deleted'
);

-- Ledger immutability: direct SQL update to a row dated in the closed period fails.
-- Uses a temporary ledger table wired to the immutability trigger.
create temporary table ledger_entries (
  id uuid primary key default gen_random_uuid(),
  entry_date date not null,
  amount numeric not null
) on commit drop;

create trigger enforce_closed_period_immutability
  before insert or update or delete on ledger_entries
  for each row
  execute function public.enforce_closed_period_immutability('ledger_entries', 'entry_date');

-- Insert into the open period succeeds.
select lives_ok(
  $$ insert into ledger_entries (entry_date, amount) values ('2026-01-15', 100) $$,
  'insert into open period succeeds'
);

-- Insert into the closed period fails.
select throws_ok(
  $$ insert into ledger_entries (entry_date, amount) values ('2026-02-15', 100) $$,
  'check_violation',
  null,
  'insert into closed period fails'
);

-- Seed a row inside the closed period by temporarily disabling the trigger, then
-- assert that a direct SQL update fails.
alter table ledger_entries disable trigger enforce_closed_period_immutability;
insert into ledger_entries (entry_date, amount) values ('2026-02-15', 100);
alter table ledger_entries enable trigger enforce_closed_period_immutability;

select throws_ok(
  $$ update ledger_entries set amount = 999 where entry_date = '2026-02-15' $$,
  'check_violation',
  null,
  'direct SQL update to a closed period fails'
);

select throws_ok(
  $$ delete from ledger_entries where entry_date = '2026-02-15' $$,
  'check_violation',
  null,
  'direct SQL delete in a closed period fails'
);

select * from finish();

rollback;