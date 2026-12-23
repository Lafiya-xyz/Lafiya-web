-- Issue #1153: make the outbox dispatcher runnable and stop it from
-- discarding or endlessly retrying events.
--
-- Adds explicit dead-letter state to public.outbox:
--   • dead_at / dead_reason — set when a row is dead-lettered (permanent
--     failure or attempts exhausted). Dead rows are never claimed again
--     until an operator replays them, so a poison event cannot clog the
--     batch. The reason is a machine-readable code; no payload is copied.
--   • next_attempt_at — earliest claim time. Transient retries and held
--     (no-handler) rows are deferred with backoff instead of being
--     re-claimed on every poll.
--
-- Row states are derived: dispatched_at set = dispatched, dead_at set =
-- dead, otherwise pending.
--
-- claim_outbox_batch keeps FOR UPDATE SKIP LOCKED, so two dispatchers
-- running together never process the same claim; it now also skips dead
-- rows and rows whose backoff has not elapsed.

alter table public.outbox
  add column if not exists dead_at timestamptz,
  add column if not exists dead_reason text,
  add column if not exists next_attempt_at timestamptz not null default now();

comment on column public.outbox.dead_at is
  'Set when the row is dead-lettered (issue #1153). Dead rows are excluded '
  'from claims and from queue lag until replayed by an operator.';
comment on column public.outbox.dead_reason is
  'Machine-readable dead-letter reason code (unknown_version, '
  'invalid_payload, permanent_error, max_attempts_exceeded). Never payload.';
comment on column public.outbox.next_attempt_at is
  'Earliest time the row may be claimed again (retry backoff / hold).';

create index if not exists outbox_dead_idx
  on public.outbox(dead_at)
  where dead_at is not null;

-- ──────────────────────────────────────────────────────────────────────────
-- Claim: pending, not dead, backoff elapsed; SKIP LOCKED for concurrency.
-- ──────────────────────────────────────────────────────────────────────────

create or replace function public.claim_outbox_batch(p_batch_size integer default 50)
returns setof public.outbox
language sql security definer set search_path = '' as $$
  update public.outbox
    set attempts = attempts + 1
  where id in (
    select id from public.outbox
    where dispatched_at is null
      and dead_at is null
      and next_attempt_at <= now()
    order by created_at
    limit p_batch_size
    for update skip locked
  )
  returning *;
$$;

revoke all on function public.claim_outbox_batch(integer) from public;
grant execute on function public.claim_outbox_batch(integer) to service_role;

-- ──────────────────────────────────────────────────────────────────────────
-- Defer a row (transient retry or no-handler hold) with backoff.
-- p_count_attempt = false for holds, so a row is not punished for a
-- handler that does not exist yet: the claim increment is undone.
-- ──────────────────────────────────────────────────────────────────────────

create or replace function public.defer_outbox_row(
  p_id uuid,
  p_delay_seconds integer,
  p_count_attempt boolean default true
)
returns void
language sql security definer set search_path = '' as $$
  update public.outbox
    set next_attempt_at = now() + make_interval(secs => greatest(p_delay_seconds, 0)),
        attempts = case when p_count_attempt then attempts
                        else greatest(attempts - 1, 0) end
  where id = p_id and dispatched_at is null and dead_at is null;
$$;

revoke all on function public.defer_outbox_row(uuid, integer, boolean) from public;
grant execute on function public.defer_outbox_row(uuid, integer, boolean) to service_role;

-- ──────────────────────────────────────────────────────────────────────────
-- Dead-letter a row with a reason code (attempt count stays on the row).
-- ──────────────────────────────────────────────────────────────────────────

create or replace function public.dead_letter_outbox_row(p_id uuid, p_reason text)
returns void
language sql security definer set search_path = '' as $$
  update public.outbox
    set dead_at = now(),
        dead_reason = left(coalesce(p_reason, 'permanent_error'), 100)
  where id = p_id and dispatched_at is null and dead_at is null;
$$;

revoke all on function public.dead_letter_outbox_row(uuid, text) from public;
grant execute on function public.dead_letter_outbox_row(uuid, text) to service_role;

-- ──────────────────────────────────────────────────────────────────────────
-- Operator commands: list / replay / discard dead rows. Payloads are
-- never returned by list; replay resets the row to pending.
-- ──────────────────────────────────────────────────────────────────────────

create or replace function public.list_dead_outbox_rows(p_limit integer default 50)
returns table (
  id uuid,
  aggregate text,
  event_type text,
  attempts integer,
  dead_reason text,
  dead_at timestamptz,
  created_at timestamptz
)
language sql security definer set search_path = '' as $$
  select id, aggregate, event_type, attempts, dead_reason, dead_at, created_at
  from public.outbox
  where dead_at is not null
  order by dead_at desc
  limit greatest(least(p_limit, 500), 1);
$$;

revoke all on function public.list_dead_outbox_rows(integer) from public;
grant execute on function public.list_dead_outbox_rows(integer) to service_role;

create or replace function public.replay_dead_outbox_row(p_id uuid)
returns void
language sql security definer set search_path = '' as $$
  update public.outbox
    set dead_at = null,
        dead_reason = null,
        attempts = 0,
        next_attempt_at = now()
  where id = p_id and dead_at is not null;
$$;

revoke all on function public.replay_dead_outbox_row(uuid) from public;
grant execute on function public.replay_dead_outbox_row(uuid) to service_role;

create or replace function public.discard_dead_outbox_row(p_id uuid)
returns void
language sql security definer set search_path = '' as $$
  delete from public.outbox
  where id = p_id and dead_at is not null;
$$;

revoke all on function public.discard_dead_outbox_row(uuid) from public;
grant execute on function public.discard_dead_outbox_row(uuid) to service_role;
