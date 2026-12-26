-- Role-aware session lifetime enforcement (idle and absolute timeouts).
--
-- The limits themselves live in lib/sessions/policy.ts. This migration adds
-- the two database entry points proxy.ts needs:
--   * my_session_lifetime()          -- read the caller's session timestamps
--                                       and CHW status (no writes).
--   * end_my_session_by_policy(...)  -- revoke the caller's current session
--                                       and record why it ended.
--
-- issued_at is user_sessions.created_at: the row is inserted on the first
-- request of a session, so it is the session's first-seen time.

-- Audit trail for sessions ended by policy. Written only by the function
-- below; owners cannot read or alter it.
create table if not exists public.session_policy_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  -- Deliberately not a foreign key: the auth session row is deleted by the
  -- same call that writes this event.
  session_id uuid not null,
  reason text not null check (reason in ('idle_timeout', 'absolute_timeout')),
  tiers text[] not null default '{}',
  created_at timestamptz not null default now()
);

comment on table public.session_policy_events is
  'Audit log of sessions ended by the server-side lifetime policy (idle or absolute timeout), with the role tiers that applied. Written only by end_my_session_by_policy().';

alter table public.session_policy_events enable row level security;

revoke all on public.session_policy_events from anon, authenticated;
grant select on public.session_policy_events to service_role;

-- Returns the caller's current session timestamps in epoch milliseconds, plus
-- whether the caller is an active CHW. Returns no rows when the session has
-- no user_sessions row yet; the caller treats that as "not expired" and the
-- normal last-seen touch creates the row.
create or replace function public.my_session_lifetime()
returns table (
  issued_at_ms bigint,
  last_seen_at_ms bigint,
  is_chw boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_session uuid;
begin
  begin
    v_session := nullif(auth.jwt() ->> 'session_id', '')::uuid;
  exception when invalid_text_representation then
    v_session := null;
  end;

  if v_user is null or v_session is null then
    return;
  end if;

  return query
    select
      floor(extract(epoch from us.created_at) * 1000)::bigint,
      floor(extract(epoch from us.last_seen_at) * 1000)::bigint,
      exists (
        select 1 from public.chw_org_members m
        where m.user_id = v_user and m.removed_at is null
      )
    from public.user_sessions us
    where us.session_id = v_session
      and us.user_id = v_user;
end;
$$;

comment on function public.my_session_lifetime() is
  'Returns the caller''s current session issued/last-seen times (epoch ms) and CHW status, for server-side lifetime policy. Read-only.';

revoke all on function public.my_session_lifetime() from public;
grant execute on function public.my_session_lifetime() to authenticated;

-- Ends the caller''s current session because a lifetime limit was reached.
-- The session is taken from the verified JWT, never from an argument, so a
-- caller can only end its own session. Deleting the auth.sessions row
-- revokes its refresh tokens; the Auth server rejects the access token on the
-- next getUser(). Returns true only when a live session was ended.
create or replace function public.end_my_session_by_policy(
  p_reason text,
  p_tiers text[]
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_session uuid;
  v_deleted integer;
begin
  begin
    v_session := nullif(auth.jwt() ->> 'session_id', '')::uuid;
  exception when invalid_text_representation then
    v_session := null;
  end;

  if v_user is null or v_session is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if p_reason not in ('idle_timeout', 'absolute_timeout') then
    raise exception 'unknown session end reason' using errcode = '22023';
  end if;

  delete from auth.sessions s
  where s.id = v_session
    and s.user_id = v_user;
  get diagnostics v_deleted = row_count;

  delete from public.user_sessions us
  where us.session_id = v_session
    and us.user_id = v_user;

  if v_deleted > 0 then
    insert into public.session_policy_events (user_id, session_id, reason, tiers)
    values (v_user, v_session, p_reason, coalesce(p_tiers, '{}'));
  end if;

  return v_deleted > 0;
end;
$$;

comment on function public.end_my_session_by_policy(text, text[]) is
  'Ends the caller''s current session after a server-side lifetime limit (idle_timeout or absolute_timeout) and records a session_policy_events row. Only the session in the caller''s JWT can be ended.';

revoke all on function public.end_my_session_by_policy(text, text[]) from public;
grant execute on function public.end_my_session_by_policy(text, text[]) to authenticated;
