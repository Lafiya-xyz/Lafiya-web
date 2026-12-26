-- Durable deduplication of inbound provider webhook deliveries (issue #1029).
--
-- Every verified inbound delivery claims (provider, delivery_id) before any
-- state change. A replayed delivery finds the live claim and is acknowledged
-- without side effects. Claims expire after a TTL so the table stays bounded.

create table public.inbound_webhook_deliveries (
  provider     text        not null,
  delivery_id  text        not null,
  received_at  timestamptz not null default now(),
  expires_at   timestamptz not null,
  primary key (provider, delivery_id)
);

comment on table public.inbound_webhook_deliveries is
  'Dedup claims for verified inbound provider webhooks (issue #1029). '
  'Holds only provider name and an opaque delivery id; no payload content.';

create index inbound_webhook_deliveries_expires_idx
  on public.inbound_webhook_deliveries(expires_at);

alter table public.inbound_webhook_deliveries enable row level security;
grant select, insert, update, delete on public.inbound_webhook_deliveries to service_role;

-- Atomically claims a delivery. Returns true for a first (or expired) claim and
-- false for a live duplicate. ON CONFLICT ... WHERE only reclaims expired rows.
create or replace function public.claim_inbound_webhook_delivery(
  p_provider     text,
  p_delivery_id  text,
  p_ttl_seconds  integer
)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_rows integer;
begin
  insert into public.inbound_webhook_deliveries(provider, delivery_id, received_at, expires_at)
  values (p_provider, p_delivery_id, now(), now() + make_interval(secs => p_ttl_seconds))
  on conflict (provider, delivery_id) do update
    set received_at = excluded.received_at,
        expires_at  = excluded.expires_at
    where public.inbound_webhook_deliveries.expires_at <= now();
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

revoke all on function public.claim_inbound_webhook_delivery(text, text, integer) from public;
grant execute on function public.claim_inbound_webhook_delivery(text, text, integer) to service_role;

create or replace function public.purge_expired_inbound_webhook_deliveries()
returns integer
language sql security definer set search_path = '' as $$
  with deleted as (
    delete from public.inbound_webhook_deliveries
     where expires_at < now()
    returning 1
  )
  select count(*)::integer from deleted;
$$;

revoke all on function public.purge_expired_inbound_webhook_deliveries() from public;
grant execute on function public.purge_expired_inbound_webhook_deliveries() to service_role;
