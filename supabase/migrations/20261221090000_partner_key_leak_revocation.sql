-- Secret-scanning leak reports: revoke a partner key and audit every report.
-- Revocation, the audit row and the `partner_api_key:key_revoked` outbox
-- event are written in one transaction, so a retried report never leaves a
-- revoked key without its event, and repeat reports emit nothing new.

create table if not exists public.partner_api_key_events (
  id          uuid        primary key default gen_random_uuid(),
  -- Plain uuid, not a foreign key: audit rows outlive the key row.
  key_id      uuid        not null,
  partner_id  text        not null,
  -- 'revoked' (first report) or 'already_revoked' (repeat report).
  action      text        not null check (action in ('revoked', 'already_revoked')),
  source      text        not null,
  report_url  text,
  created_at  timestamptz not null default now()
);

create index if not exists partner_api_key_events_partner_idx
  on public.partner_api_key_events (partner_id, created_at desc);

alter table public.partner_api_key_events enable row level security;
revoke update, delete on public.partner_api_key_events from anon, authenticated, service_role;

create or replace function public.revoke_partner_api_key_leaked(
  p_key_hash text, p_source text, p_report_url text)
returns table (outcome text, key_id uuid, partner_id text)
language plpgsql security definer set search_path = '' as $$
declare
  v_key public.partner_api_keys;
  v_outcome text;
begin
  select * into v_key from public.partner_api_keys where key_hash = p_key_hash for update;
  if not found then
    return;
  end if;

  if v_key.revoked_at is null then
    update public.partner_api_keys set revoked_at = now() where id = v_key.id;
    v_outcome := 'revoked';
    insert into public.outbox (aggregate, event_type, payload)
    values ('partner_api_key', 'key_revoked', jsonb_build_object(
      'schema_version', 1,
      'key_id', v_key.id,
      'partner_id', v_key.partner_id,
      'key_prefix', v_key.key_prefix,
      'reason', 'leaked_report'));
  else
    v_outcome := 'already_revoked';
  end if;

  insert into public.partner_api_key_events (key_id, partner_id, action, source, report_url)
  values (v_key.id, v_key.partner_id, v_outcome, left(p_source, 128), left(p_report_url, 2048));

  outcome := v_outcome;
  key_id := v_key.id;
  partner_id := v_key.partner_id;
  return next;
end;
$$;

revoke all on function public.revoke_partner_api_key_leaked(text, text, text) from public, anon, authenticated;
grant execute on function public.revoke_partner_api_key_leaked(text, text, text) to service_role;
