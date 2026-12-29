-- Issue #1087: legal holds + retention tiers.
--
-- A legal hold suspends deletion for a scoped set of records. Holds are
-- created and released only through the two RPCs below, which require an
-- approver distinct from the requester and write an immutable audit row.
-- Purge routines consult public.legal_hold_blocks() before deleting.

create table public.legal_holds (
  id             uuid        primary key default gen_random_uuid(),
  scope_table    text        not null check (length(trim(scope_table)) > 0),
  scope_key      text        not null check (length(trim(scope_key)) > 0),
  reason         text        not null check (length(trim(reason)) > 0),
  status         text        not null default 'pending'
                             check (status in ('pending', 'active', 'released')),
  requested_by   uuid        not null references auth.users(id),
  approved_by    uuid        references auth.users(id),
  released_by    uuid        references auth.users(id),
  created_at     timestamptz not null default now(),
  approved_at    timestamptz,
  released_at    timestamptz,
  review_due_at  timestamptz not null default (now() + interval '90 days'),
  check (approved_by is null or approved_by <> requested_by),
  check (released_by is null or released_by <> requested_by)
);

create index legal_holds_scope_idx
  on public.legal_holds(scope_table, scope_key) where status = 'active';
create index legal_holds_review_due_idx
  on public.legal_holds(review_due_at) where status = 'active';

-- Append-only lifecycle audit for holds.
create table public.legal_hold_audit (
  id          uuid        primary key default gen_random_uuid(),
  hold_id     uuid        not null references public.legal_holds(id),
  action      text        not null check (action in ('requested', 'approved', 'released')),
  actor_id    uuid        not null references auth.users(id),
  reason      text        not null check (length(trim(reason)) > 0),
  created_at  timestamptz not null default now()
);

create index legal_hold_audit_hold_idx on public.legal_hold_audit(hold_id, created_at);

alter table public.legal_holds enable row level security;
alter table public.legal_hold_audit enable row level security;
revoke update, delete on public.legal_holds from anon, authenticated, service_role;
revoke update, delete on public.legal_hold_audit from anon, authenticated, service_role;

-- True when an active hold covers (p_table, p_key). Purge routines call this
-- to skip held rows.
create or replace function public.legal_hold_blocks(p_table text, p_key text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.legal_holds
    where status = 'active'
      and scope_table = p_table
      and scope_key = p_key
  );
$$;

-- Request a hold. Starts 'pending'; deletion is NOT suspended until approved.
create or replace function public.request_legal_hold(
  p_scope_table text, p_scope_key text, p_reason text
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_actor uuid := auth.uid();
begin
  if v_actor is null then
    raise exception using errcode = '28000', message = 'AUTH_REQUIRED';
  end if;
  insert into public.legal_holds(scope_table, scope_key, reason, requested_by)
    values (p_scope_table, p_scope_key, p_reason, v_actor)
    returning id into v_id;
  insert into public.legal_hold_audit(hold_id, action, actor_id, reason)
    values (v_id, 'requested', v_actor, p_reason);
  return v_id;
end;
$$;

-- Approve a pending hold. The approver must differ from the requester.
create or replace function public.approve_legal_hold(p_hold_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_hold public.legal_holds;
begin
  if v_actor is null then
    raise exception using errcode = '28000', message = 'AUTH_REQUIRED';
  end if;
  select * into v_hold from public.legal_holds where id = p_hold_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'HOLD_NOT_FOUND';
  end if;
  if v_hold.status <> 'pending' then
    raise exception using errcode = '22023', message = 'HOLD_NOT_PENDING';
  end if;
  if v_hold.requested_by = v_actor then
    raise exception using errcode = '42501', message = 'APPROVER_MUST_DIFFER';
  end if;
  update public.legal_holds
    set status = 'active', approved_by = v_actor, approved_at = now()
    where id = p_hold_id;
  insert into public.legal_hold_audit(hold_id, action, actor_id, reason)
    values (p_hold_id, 'approved', v_actor, p_reason);
end;
$$;

-- Release an active hold. Requires a distinct releaser and a reason.
create or replace function public.release_legal_hold(p_hold_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_hold public.legal_holds;
begin
  if v_actor is null then
    raise exception using errcode = '28000', message = 'AUTH_REQUIRED';
  end if;
  select * into v_hold from public.legal_holds where id = p_hold_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'HOLD_NOT_FOUND';
  end if;
  if v_hold.status <> 'active' then
    raise exception using errcode = '22023', message = 'HOLD_NOT_ACTIVE';
  end if;
  if v_hold.requested_by = v_actor then
    raise exception using errcode = '42501', message = 'RELEASER_MUST_DIFFER';
  end if;
  update public.legal_holds
    set status = 'released', released_by = v_actor, released_at = now()
    where id = p_hold_id;
  insert into public.legal_hold_audit(hold_id, action, actor_id, reason)
    values (p_hold_id, 'released', v_actor, p_reason);
end;
$$;

-- Quarterly review: active holds whose review window has elapsed.
create or replace function public.legal_holds_due_for_review()
returns setof public.legal_holds
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select * from public.legal_holds
  where status = 'active' and review_due_at <= now();
$$;

-- ── Purge routines skip held rows (Issue #1087) ────────────────────────────
-- Each purge below is redefined to exclude rows covered by an active hold.
-- The hold scope key is the row's primary key rendered as text.

create or replace function public.purge_expired_limits(p_batch_size integer default 1000)
returns table (rate_limits_purged integer, frequency_limits_purged integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rate_limits_purged integer;
  v_frequency_limits_purged integer;
begin
  delete from public.rate_limits
  where ctid in (
    select ctid from public.rate_limits
    where (blocked_until is null or blocked_until < now())
      and updated_at < now() - interval '1 hour'
      and not public.legal_hold_blocks('rate_limits', key::text)
    limit p_batch_size
  );
  get diagnostics v_rate_limits_purged = row_count;

  delete from public.frequency_limits
  where ctid in (
    select ctid from public.frequency_limits
    where window_start + (window_seconds * interval '1 second') < now() - interval '1 hour'
      and not public.legal_hold_blocks('frequency_limits', key::text)
    limit p_batch_size
  );
  get diagnostics v_frequency_limits_purged = row_count;

  return query select v_rate_limits_purged, v_frequency_limits_purged;
end;
$$;

create or replace function public.purge_expired_idempotency_keys()
returns integer
language sql security definer set search_path = '' as $$
  with deleted as (
    delete from public.idempotency_keys
     where created_at < now() - interval '24 hours'
       and not public.legal_hold_blocks('idempotency_keys', id::text)
    returning id
  )
  select count(*)::integer from deleted;
$$;

create or replace function public.purge_expired_user_sessions()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer;
begin
  delete from public.user_sessions us
  where (us.last_seen_at < now() - interval '30 days'
    or not exists (
      select 1 from auth.sessions s
      where s.id = us.session_id
        and (s.not_after is null or s.not_after > now())
    ))
    and not public.legal_hold_blocks('user_sessions', us.id::text);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

create or replace function public.purge_expired_walk_in_cards()
returns integer
language sql
security definer
set search_path = ''
as $$
  with purged as (
    delete from public.walk_in_cards
     where claimed_at is null and expires_at <= now()
       and not public.legal_hold_blocks('walk_in_cards', id::text)
    returning 1
  )
  select count(*)::integer from purged;
$$;

revoke all on function public.legal_hold_blocks(text, text) from public;
revoke all on function public.request_legal_hold(text, text, text) from public;
revoke all on function public.approve_legal_hold(uuid, text) from public;
revoke all on function public.release_legal_hold(uuid, text) from public;
revoke all on function public.legal_holds_due_for_review() from public;
grant execute on function public.legal_hold_blocks(text, text) to service_role;
grant execute on function public.request_legal_hold(text, text, text) to authenticated, service_role;
grant execute on function public.approve_legal_hold(uuid, text) to authenticated, service_role;
grant execute on function public.release_legal_hold(uuid, text) to authenticated, service_role;
grant execute on function public.legal_holds_due_for_review() to authenticated, service_role;
