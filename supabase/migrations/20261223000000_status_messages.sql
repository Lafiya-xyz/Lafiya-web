-- Issue #1086: operator-published, localized, audience-targeted incident
-- banners. Rows are written only by the service role (operator CLI / admin
-- route); the public reads them through the signed, cacheable endpoint
-- /api/status/messages. High-severity messages require a second, distinct
-- operator to approve before they become visible (four-eyes).
create table if not exists public.status_messages (
  id            uuid        primary key default gen_random_uuid(),
  severity      text        not null check (severity in ('info', 'warning', 'critical')),
  audience      text        not null check (audience in ('all', 'patients', 'responders', 'chw')),
  locale        text        not null default 'en' check (locale ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  -- Plain text only: the template rejects arbitrary HTML (no tags, no
  -- entities) so a banner can never become an injection vector.
  body          text        not null check (
                              length(trim(body)) between 1 and 500
                              and body !~ '[<>]'
                            ),
  link_url      text        check (link_url is null or link_url ~ '^https://'),
  starts_at     timestamptz not null default now(),
  expires_at    timestamptz not null,
  created_by    uuid        not null references auth.users(id),
  approved_by   uuid        references auth.users(id),
  approved_at   timestamptz,
  created_at    timestamptz not null default now(),
  constraint status_messages_expiry_after_start check (expires_at > starts_at),
  -- Four-eyes: a critical message is only publishable once a *different*
  -- operator has approved it.
  constraint status_messages_four_eyes check (
    severity <> 'critical'
    or (approved_by is not null and approved_by <> created_by)
  )
);

create index if not exists status_messages_active_idx
  on public.status_messages(audience, locale, expires_at desc);

-- RLS enabled with no policies: default-deny for anon/authenticated. The
-- public endpoint reads through the service role and signs its response.
alter table public.status_messages enable row level security;
revoke update, delete on public.status_messages from anon, authenticated, service_role;

-- Publishing is audited: every insert/approval lands in operator_audit_log.
create or replace function public.audit_status_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.operator_audit_log (actor_id, command, args, reason, environment)
  values (
    coalesce(new.approved_by, new.created_by),
    case when tg_op = 'INSERT' then 'status_message.publish' else 'status_message.update' end,
    jsonb_build_object(
      'status_message_id', new.id,
      'severity', new.severity,
      'audience', new.audience,
      'locale', new.locale,
      'expires_at', new.expires_at
    ),
    'incident banner lifecycle',
    coalesce(current_setting('app.environment', true), 'unknown')
  );
  return new;
end;
$$;

drop trigger if exists status_messages_audit on public.status_messages;
create trigger status_messages_audit
  after insert or update on public.status_messages
  for each row execute function public.audit_status_message();
