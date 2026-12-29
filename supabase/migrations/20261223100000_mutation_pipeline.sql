-- Declarative mutation pipeline (issue #1022).
--
-- lib/mutations/define-mutation.ts sends every state-changing action's domain
-- write, audit entry and outbox event as ONE RPC call. Each RPC calls
-- public.mutation_record_effects() inside its own transaction, so:
--   • a crash or error between the domain write and the audit/outbox insert
--     leaves none of them committed;
--   • no committed domain write exists without its audit row.
--
-- The pipeline passes two arguments to every migrated RPC:
--   p_audit   jsonb  {"action": "<name>", "meta": {...opaque, no PHI...}}
--   p_outbox  jsonb  {"aggregate", "event_type", "payload"} or null

-- ──────────────────────────────────────────────────────────────────────────
-- Audit trail for pipeline mutations. Append-only; written only by the
-- security-definer functions below. Authenticated users have no access.
-- ──────────────────────────────────────────────────────────────────────────

create table public.mutation_audit_log (
  id         uuid        primary key default gen_random_uuid(),
  actor_id   uuid        not null,
  action     text        not null check (length(action) between 1 and 100),
  meta       jsonb       not null default '{}',
  created_at timestamptz not null default now()
);

comment on table public.mutation_audit_log is
  'Audit row per pipeline mutation (issue #1022). Written in the same '
  'transaction as the domain write. meta must never contain PHI or tokens.';

alter table public.mutation_audit_log enable row level security;
revoke all on public.mutation_audit_log from public, anon, authenticated;
grant select on public.mutation_audit_log to service_role;

create index mutation_audit_log_actor_idx
  on public.mutation_audit_log(actor_id, created_at desc);

-- ──────────────────────────────────────────────────────────────────────────
-- Shared effect writer. Must be called from inside a domain RPC so that the
-- audit row and outbox event commit with the domain write.
-- ──────────────────────────────────────────────────────────────────────────

create or replace function public.mutation_record_effects(
  p_actor_id uuid,
  p_audit    jsonb,
  p_outbox   jsonb
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_audit is null or nullif(p_audit->>'action', '') is null then
    raise exception using errcode = '22023', message = 'AUDIT_ACTION_REQUIRED';
  end if;

  insert into public.mutation_audit_log(actor_id, action, meta)
  values (
    p_actor_id,
    p_audit->>'action',
    coalesce(p_audit->'meta', '{}'::jsonb)
  );

  if p_outbox is not null then
    insert into public.outbox(aggregate, event_type, payload)
    values (
      p_outbox->>'aggregate',
      p_outbox->>'event_type',
      coalesce(p_outbox->'payload', '{}'::jsonb)
    );
  end if;
end;
$$;

-- Callable only from other security-definer functions (owner privilege).
revoke all on function public.mutation_record_effects(uuid, jsonb, jsonb) from public;

-- ──────────────────────────────────────────────────────────────────────────
-- Card regeneration (migrated mutation: regenerateCardId).
-- Returns the new card_public_id, or null when the caller has no profile
-- (in which case nothing is written and no audit row is recorded).
-- ──────────────────────────────────────────────────────────────────────────

create or replace function public.regenerate_card_public_id(
  p_audit  jsonb,
  p_outbox jsonb default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_user    uuid := auth.uid();
  v_new     uuid := gen_random_uuid();
  v_updated uuid;
begin
  if v_user is null then
    raise exception using errcode = '42501', message = 'AUTH_REQUIRED';
  end if;

  update public.profiles
    set card_public_id = v_new
    where user_id = v_user
    returning card_public_id into v_updated;

  if v_updated is null then
    return null;
  end if;

  perform public.mutation_record_effects(v_user, p_audit, p_outbox);
  return v_updated;
end;
$$;

revoke all on function public.regenerate_card_public_id(jsonb, jsonb) from public;
grant execute on function public.regenerate_card_public_id(jsonb, jsonb) to authenticated;

-- ──────────────────────────────────────────────────────────────────────────
-- Profile save (migrated mutation: upsertProfile).
-- Same body as the outbox migration's save_record_revision, plus the audit
-- row. The record_saved outbox event stays inline because it needs the new
-- revision id, so the pipeline declares that outbox stage as skipped.
-- ──────────────────────────────────────────────────────────────────────────

drop function if exists public.save_record_revision(uuid, jsonb, jsonb, jsonb, text);

create or replace function public.save_record_revision(
  p_expected_revision_id uuid,
  p_emergency_data       jsonb,
  p_provenance           jsonb,
  p_disclosure_policy    jsonb,
  p_commitment           text,
  p_audit                jsonb,
  p_outbox               jsonb default null
) returns public.record_revisions
language plpgsql security definer set search_path = '' as $$
declare
  v_profile  public.profiles;
  v_previous public.record_revisions;
  v_revision public.record_revisions;
  v_state    public.record_lifecycle_state;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTH_REQUIRED';
  end if;
  if p_commitment !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'INVALID_COMMITMENT';
  end if;

  select * into v_profile from public.profiles where user_id = auth.uid() for update;
  if found then
    if v_profile.current_revision_id is distinct from p_expected_revision_id then
      raise exception using errcode = '40001', message = 'STALE_REVISION',
        detail = coalesce(v_profile.current_revision_id::text, 'none');
    end if;
    select * into v_previous
      from public.record_revisions where id = v_profile.current_revision_id;
    v_state := case
      when v_previous.lifecycle_state = 'verified'
        then 'stale_after_edit'::public.record_lifecycle_state
      else 'shareable'::public.record_lifecycle_state
    end;
  elsif p_expected_revision_id is not null then
    raise exception using errcode = '40001', message = 'STALE_REVISION', detail = 'none';
  else
    perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 0));
    select * into v_profile from public.profiles where user_id = auth.uid() for update;
    if found then
      raise exception using errcode = '40001', message = 'STALE_REVISION',
        detail = v_profile.current_revision_id::text;
    end if;
    v_state := 'shareable';
  end if;

  insert into public.record_revisions(
    user_id, predecessor_id, revision_number, lifecycle_state,
    emergency_data, provenance, disclosure_policy, commitment, created_by
  ) values (
    auth.uid(),
    v_profile.current_revision_id,
    coalesce(v_previous.revision_number, 0) + 1,
    v_state,
    p_emergency_data,
    p_provenance,
    p_disclosure_policy,
    p_commitment,
    auth.uid()
  ) returning * into v_revision;

  insert into public.profiles(
    user_id, name, date_of_birth, photo_url, language,
    blood_group, genotype, allergies, medications, chronic_conditions,
    emergency_contacts, disclosure_policy, current_revision_id
  ) values (
    auth.uid(),
    p_emergency_data->>'name',
    nullif(p_emergency_data->>'date_of_birth', '')::date,
    nullif(p_emergency_data->>'photo_url', ''),
    nullif(p_emergency_data->>'language', ''),
    (p_emergency_data->>'blood_group')::public.blood_group_enum,
    (p_emergency_data->>'genotype')::public.genotype_enum,
    array(select jsonb_array_elements_text(p_emergency_data->'allergies')),
    array(select jsonb_array_elements_text(p_emergency_data->'medications')),
    array(select jsonb_array_elements_text(p_emergency_data->'chronic_conditions')),
    p_emergency_data->'emergency_contacts',
    p_disclosure_policy,
    v_revision.id
  ) on conflict(user_id) do update set
    name               = excluded.name,
    date_of_birth      = excluded.date_of_birth,
    photo_url          = excluded.photo_url,
    language           = excluded.language,
    blood_group        = excluded.blood_group,
    genotype           = excluded.genotype,
    allergies          = excluded.allergies,
    medications        = excluded.medications,
    chronic_conditions = excluded.chronic_conditions,
    emergency_contacts = excluded.emergency_contacts,
    disclosure_policy  = excluded.disclosure_policy,
    current_revision_id = excluded.current_revision_id;

  update public.reattestation_requests
    set status = 'superseded'
    where user_id = auth.uid()
      and status in ('pending', 'under_review')
      and revision_id is distinct from v_revision.id;

  -- ── Outbox: record_saved (issue #624), written with the revision ────────
  -- Only the opaque commitment hash is stored — no PHI, no capability tokens.
  insert into public.outbox(aggregate, event_type, payload)
  values (
    'record_revision',
    'record_saved',
    jsonb_build_object(
      'revision_id',  v_revision.id,
      'commitment',   p_commitment,
      'user_id_hash', encode(digest(auth.uid()::text, 'sha256'), 'hex')
    )
  );
  -- ────────────────────────────────────────────────────────────────────────

  -- ── Audit (issue #1022): same transaction as the revision ───────────────
  perform public.mutation_record_effects(auth.uid(), p_audit, p_outbox);

  return v_revision;
end;
$$;

revoke all on function public.save_record_revision(uuid, jsonb, jsonb, jsonb, text, jsonb, jsonb) from public;
grant execute on function public.save_record_revision(uuid, jsonb, jsonb, jsonb, text, jsonb, jsonb) to authenticated;
