-- Bitemporal history for governed record revisions (issue #1025).
--
-- Every revision is an immutable snapshot of the emergency card facts
-- (allergies, medications, conditions, blood data, ...). Each one now carries:
--   valid_from / valid_to   valid time: when the snapshot was true for the patient
--   recorded_at             transaction time: when the system recorded it
--   superseded_at           transaction time at which it stopped being the
--                           believed state (set by the successor's insert)
--   render_template_id      the card template that rendered it
-- The disclosure_policy column (already versioned) is the visibility policy
-- that applied to it.
--
-- Known limit: valid time is per revision, not per fact. A retroactive
-- correction ("present since childhood") needs the per-fact model and is
-- deliberately rejected here so the timeline cannot silently be rewritten.

create extension if not exists btree_gist with schema extensions;

alter table public.record_revisions
  add column valid_from timestamptz,
  add column valid_to timestamptz,
  add column recorded_at timestamptz,
  add column superseded_at timestamptz,
  add column render_template_id text not null default 'emergency-card-v1'
    check (render_template_id ~ '^[a-z0-9][a-z0-9.-]*-v[0-9]+$');

-- Existing revisions: transaction time is the creation time. Valid time starts
-- at creation too. Each user's timeline is closed in creation order, so the
-- ranges never overlap. This approximates supersession for pre-existing rows.
update public.record_revisions set valid_from = created_at, recorded_at = created_at;

update public.record_revisions r
set valid_to = n.next_at, superseded_at = n.next_at
from (
  select id,
    lead(valid_from) over (partition by user_id order by valid_from, revision_number) as next_at
  from public.record_revisions
) n
where r.id = n.id and n.next_at is not null;

alter table public.record_revisions
  alter column valid_from set not null,
  alter column valid_from set default now(),
  alter column recorded_at set not null,
  alter column recorded_at set default now(),
  add constraint record_revisions_valid_range_check
    check (valid_to is null or valid_to >= valid_from),
  add constraint record_revisions_superseded_after_recorded_check
    check (superseded_at is null or superseded_at >= recorded_at);

-- A new revision closes the subject's open revisions: valid time ends where
-- the new one starts, and transaction time records the supersession. This runs
-- for save_record_revision() and merge_patient_accounts() alike.
create or replace function public.record_revisions_supersede_open()
returns trigger language plpgsql set search_path = '' as $$
begin
  if exists (
    select 1 from public.record_revisions r
    where r.user_id = new.user_id and r.superseded_at is null
      and r.valid_from > new.valid_from
  ) then
    raise exception using errcode = '22023', message = 'VALID_FROM_BEFORE_PREDECESSOR';
  end if;

  update public.record_revisions
    set valid_to = new.valid_from, superseded_at = new.recorded_at
  where user_id = new.user_id and superseded_at is null;

  return new;
end;
$$;

create trigger record_revisions_supersede_open
  before insert on public.record_revisions
  for each row execute function public.record_revisions_supersede_open();

-- At most one believed-current revision is valid at any instant per subject.
-- Deferred so the merge can re-parent a loser's open revision and let the
-- survivor's new head close it within the same transaction.
alter table public.record_revisions
  add constraint record_revisions_current_valid_time_excl
  exclude using gist (
    user_id with =,
    tstzrange(valid_from, valid_to, '[)') with &&
  ) where (superseded_at is null)
  deferrable initially deferred;

-- The revision that was believed (recorded_at <= T) and valid (valid_from <=
-- V < valid_to) at the requested instants. as_of(now, now) is the head.
create or replace function public.record_revision_as_of(
  p_user_id uuid,
  p_valid_at timestamptz,
  p_recorded_at timestamptz
) returns public.record_revisions
language sql stable security definer set search_path = '' as $$
  select r.* from public.record_revisions r
  where r.user_id = p_user_id
    and r.recorded_at <= p_recorded_at
    and (r.superseded_at is null or r.superseded_at > p_recorded_at)
    and r.valid_from <= p_valid_at
    and (r.valid_to is null or r.valid_to > p_valid_at)
  order by r.valid_from desc, r.recorded_at desc
  limit 1;
$$;

revoke all on function public.record_revision_as_of(uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_revision_as_of(uuid, timestamptz, timestamptz)
  to service_role;
