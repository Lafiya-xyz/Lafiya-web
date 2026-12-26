-- Issue #1111: Household card bundles for caregivers.
--
-- A guardian with active authority over each member can mint ONE QR capability
-- that resolves to the members' individual emergency cards. Membership is
-- resolved at scan time from public.guardianships, so revoking a member's
-- delegation removes them from the bundle on the next scan.
--
-- Creates:
--   public.household_bundles            — bundle + hashed capability token
--   public.household_bundle_members     — explicit membership rows
--   public.household_bundle_access_events — per-member access log
--   create_household_bundle()           — RPC: guardian mints a bundle
--   revoke_household_bundle()           — RPC: guardian revokes a bundle
--   resolve_household_bundle()          — RPC: scan-time resolution
--   record_household_bundle_access_event() — service-role per-member logging
--
-- Privacy: the bundle list projection exposes only member display names and
-- card public ids — never PHI fields, capability tokens, or digests.

create table public.household_bundles (
  id uuid primary key default gen_random_uuid(),
  guardian_user_id uuid not null references auth.users(id) on delete cascade,
  token_digest text not null unique check (token_digest ~ '^[0-9a-f]{64}$'),
  label text check (label is null or char_length(label) between 1 and 120),
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  last_resolved_at timestamptz,
  created_at timestamptz not null default now(),
  constraint household_bundle_expiry check (expires_at > issued_at)
);
create index household_bundles_owner_idx
  on public.household_bundles(guardian_user_id, created_at desc);
create index household_bundles_expiry_idx
  on public.household_bundles(expires_at) where revoked_at is null;

create table public.household_bundle_members (
  id uuid primary key default gen_random_uuid(),
  bundle_id uuid not null references public.household_bundles(id) on delete cascade,
  dependant_id uuid not null references public.dependants(id) on delete cascade,
  added_at timestamptz not null default now(),
  unique (bundle_id, dependant_id)
);
create index household_bundle_members_bundle_idx
  on public.household_bundle_members(bundle_id);

-- Per-member access events. Aggregate-friendly and non-identifying: no
-- capability, IP, user agent, or health data.
create table public.household_bundle_access_events (
  id uuid primary key default gen_random_uuid(),
  bundle_id uuid references public.household_bundles(id) on delete set null,
  dependant_id uuid references public.dependants(id) on delete set null,
  guardian_user_id uuid not null references auth.users(id) on delete cascade,
  outcome text not null check (outcome in ('served', 'inactive')),
  observed_at timestamptz not null default now()
);
create index household_bundle_access_events_owner_time_idx
  on public.household_bundle_access_events(guardian_user_id, observed_at desc);
create index household_bundle_access_events_dependant_idx
  on public.household_bundle_access_events(dependant_id, observed_at desc);

alter table public.household_bundles enable row level security;
alter table public.household_bundle_members enable row level security;
alter table public.household_bundle_access_events enable row level security;

create policy household_bundles_select_own on public.household_bundles
  for select to authenticated using (auth.uid() = guardian_user_id);
create policy household_bundle_members_select_own on public.household_bundle_members
  for select to authenticated using (
    exists (
      select 1 from public.household_bundles b
      where b.id = bundle_id and b.guardian_user_id = auth.uid()
    )
  );
create policy household_bundle_access_events_select_own
  on public.household_bundle_access_events
  for select to authenticated using (auth.uid() = guardian_user_id);

revoke all on public.household_bundles,
  public.household_bundle_members,
  public.household_bundle_access_events from anon, authenticated;
grant select on public.household_bundles,
  public.household_bundle_members,
  public.household_bundle_access_events to authenticated;

-- ---------------------------------------------------------------------------
-- RPC: create_household_bundle
-- ---------------------------------------------------------------------------
-- The guardian must hold active authority over every member at mint time.
-- Membership is re-checked at scan time, so this is a mint-time guard only.

create function public.create_household_bundle(
  p_token_digest text,
  p_dependant_ids uuid[],
  p_expires_at timestamptz,
  p_label text default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_bundle_id uuid;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTH_REQUIRED';
  end if;
  if p_token_digest !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'INVALID_TOKEN_DIGEST';
  end if;
  if p_dependant_ids is null or array_length(p_dependant_ids, 1) is null then
    raise exception using errcode = '22023', message = 'EMPTY_BUNDLE';
  end if;
  if p_expires_at <= now() then
    raise exception using errcode = '22023', message = 'INVALID_EXPIRY';
  end if;

  -- Every member must be an active dependant of the calling guardian.
  if exists (
    select 1 from unnest(p_dependant_ids) as d(id)
    where not exists (
      select 1 from public.dependants dep
      where dep.id = d.id and dep.guardian_user_id = auth.uid()
    )
  ) then
    raise exception using errcode = '42501', message = 'NOT_AUTHORIZED_FOR_MEMBER';
  end if;

  insert into public.household_bundles (guardian_user_id, token_digest, label, expires_at)
  values (auth.uid(), p_token_digest, p_label, p_expires_at)
  returning id into v_bundle_id;

  insert into public.household_bundle_members (bundle_id, dependant_id)
  select v_bundle_id, distinct_id
  from (select distinct unnest(p_dependant_ids) as distinct_id) s;

  return v_bundle_id;
end;
$$;

create function public.revoke_household_bundle(p_bundle_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTH_REQUIRED';
  end if;
  update public.household_bundles set revoked_at = coalesce(revoked_at, now())
    where id = p_bundle_id and guardian_user_id = auth.uid();
  if not found then
    raise exception using errcode = 'P0002', message = 'BUNDLE_NOT_FOUND';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC: resolve_household_bundle
-- ---------------------------------------------------------------------------
-- Returns the bundle list projection: one row per member that still has
-- active authority. Revoked members are dropped on the next scan. The
-- projection carries only display name + card public id — no PHI fields.

create function public.resolve_household_bundle(p_token_digest text)
returns table (
  access_state text,
  bundle_id uuid,
  dependant_id uuid,
  display_name text,
  card_public_id uuid
)
language plpgsql security definer set search_path = '' as $$
declare v_bundle public.household_bundles;
begin
  if p_token_digest !~ '^[0-9a-f]{64}$' then
    return query select 'inactive'::text, null::uuid, null::uuid, null::text, null::uuid;
    return;
  end if;

  select * into v_bundle from public.household_bundles
    where token_digest = p_token_digest for update;

  if not found or v_bundle.revoked_at is not null or v_bundle.expires_at <= now() then
    return query select 'inactive'::text, null::uuid, null::uuid, null::text, null::uuid;
    return;
  end if;

  update public.household_bundles set last_resolved_at = now()
    where id = v_bundle.id;

  return query
  select 'active'::text, v_bundle.id, dep.id, dep.name, dep.card_public_id
  from public.household_bundle_members m
  join public.dependants dep on dep.id = m.dependant_id
  where m.bundle_id = v_bundle.id
    and dep.guardian_user_id = v_bundle.guardian_user_id
    and exists (
      select 1 from public.guardianships g
      where g.guardian_id = v_bundle.guardian_user_id
        and g.dependant_profile_id = dep.id
        and g.revoked_at is null
    );

  if not found then
    return query select 'inactive'::text, null::uuid, null::uuid, null::text, null::uuid;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC: record_household_bundle_access_event (service role only)
-- ---------------------------------------------------------------------------

create function public.record_household_bundle_access_event(
  p_bundle_id uuid, p_dependant_id uuid, p_outcome text
) returns void language plpgsql security definer set search_path = '' as $$
declare v_guardian uuid;
begin
  if p_outcome not in ('served', 'inactive') then
    raise exception using errcode = '22023', message = 'INVALID_ACCESS_EVENT';
  end if;
  select guardian_user_id into v_guardian
    from public.household_bundles where id = p_bundle_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'BUNDLE_NOT_FOUND';
  end if;
  delete from public.household_bundle_access_events
    where observed_at < now() - interval '90 days';
  insert into public.household_bundle_access_events
    (bundle_id, dependant_id, guardian_user_id, outcome)
  values (p_bundle_id, p_dependant_id, v_guardian, p_outcome);
end;
$$;

revoke all on function public.create_household_bundle(text, uuid[], timestamptz, text) from public;
revoke all on function public.revoke_household_bundle(uuid) from public;
revoke all on function public.resolve_household_bundle(text) from public;
revoke all on function public.record_household_bundle_access_event(uuid, uuid, text) from public;

grant execute on function public.create_household_bundle(text, uuid[], timestamptz, text) to authenticated;
grant execute on function public.revoke_household_bundle(uuid) to authenticated;
grant execute on function public.resolve_household_bundle(text) to anon, authenticated;
grant execute on function public.record_household_bundle_access_event(uuid, uuid, text) to service_role;

comment on function public.resolve_household_bundle(text) is
  'Issue #1111: resolves a household bundle capability to the member list projection. Membership is re-checked against active guardianships on every scan.';
