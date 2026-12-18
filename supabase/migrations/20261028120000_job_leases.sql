-- Issue #694: leased job runner with heartbeats and a stuck-job reaper.
-- Issue #693: `last_success_at` doubles as the per-job heartbeat row read by
-- the readiness probe to detect missed scheduled runs.

create table if not exists public.job_leases (
  job_name text primary key,
  holder text,
  acquired_at timestamptz,
  heartbeat_at timestamptz,
  expires_at timestamptz not null default now(),
  takeover_count integer not null default 0,
  last_success_at timestamptz
);

alter table public.job_leases enable row level security;
revoke all on public.job_leases from anon, authenticated;
grant select, insert, update on public.job_leases to service_role;

-- Acquire (or renew) a lease. The row lock serializes concurrent acquirers so
-- two invocations can never both hold the same job. `took_over` is true when
-- an expired lease held by a different runner was taken over.
create or replace function public.acquire_job_lease(
  p_job_name text,
  p_holder text,
  p_ttl_seconds integer
)
returns table (acquired boolean, took_over boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_holder text;
  v_expires timestamptz;
  v_took_over boolean;
begin
  insert into public.job_leases (job_name) values (p_job_name)
  on conflict (job_name) do nothing;

  select l.holder, l.expires_at into v_holder, v_expires
  from public.job_leases l
  where l.job_name = p_job_name
  for update;

  if v_holder is not null and v_holder <> p_holder and v_expires > now() then
    return query select false, false;
    return;
  end if;

  v_took_over := v_holder is not null and v_holder <> p_holder;

  update public.job_leases
  set holder = p_holder,
      acquired_at = case when v_holder = p_holder then acquired_at else now() end,
      heartbeat_at = now(),
      expires_at = now() + make_interval(secs => p_ttl_seconds),
      takeover_count = takeover_count + v_took_over::integer
  where job_name = p_job_name;

  return query select true, v_took_over;
end;
$$;

create or replace function public.heartbeat_job_lease(
  p_job_name text,
  p_holder text,
  p_ttl_seconds integer
)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with renewed as (
    update public.job_leases
    set heartbeat_at = now(),
        expires_at = now() + make_interval(secs => p_ttl_seconds)
    where job_name = p_job_name and holder = p_holder and expires_at > now()
    returning 1
  )
  select exists (select 1 from renewed);
$$;

create or replace function public.release_job_lease(
  p_job_name text,
  p_holder text,
  p_succeeded boolean
)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.job_leases
  set holder = null,
      expires_at = now(),
      last_success_at = case when p_succeeded then now() else last_success_at end
  where job_name = p_job_name and holder = p_holder;
$$;

-- Record a successful run for jobs that do not hold a lease.
create or replace function public.record_job_success(p_job_name text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.job_leases (job_name, last_success_at)
  values (p_job_name, now())
  on conflict (job_name) do update set last_success_at = now();
$$;

-- Reap expired leases left behind by crashed runners. Returns the reaped job
-- names so the caller can log a takeover event for each.
create or replace function public.reap_expired_job_leases()
returns setof text
language sql
security definer
set search_path = ''
as $$
  update public.job_leases
  set holder = null,
      takeover_count = takeover_count + 1
  where holder is not null and expires_at <= now()
  returning job_name;
$$;

revoke all on function public.acquire_job_lease(text, text, integer) from public, anon, authenticated;
revoke all on function public.heartbeat_job_lease(text, text, integer) from public, anon, authenticated;
revoke all on function public.release_job_lease(text, text, boolean) from public, anon, authenticated;
revoke all on function public.record_job_success(text) from public, anon, authenticated;
revoke all on function public.reap_expired_job_leases() from public, anon, authenticated;
grant execute on function public.acquire_job_lease(text, text, integer) to service_role;
grant execute on function public.heartbeat_job_lease(text, text, integer) to service_role;
grant execute on function public.release_job_lease(text, text, boolean) to service_role;
grant execute on function public.record_job_success(text) to service_role;
grant execute on function public.reap_expired_job_leases() to service_role;

-- Issue #1060: shard indexer event ingestion across workers by ledger range.
-- Catch-up work is split into disjoint inclusive ledger-range chunks that
-- workers lease with heartbeats. Chunks are fetched/decoded in parallel but
-- applied in ledger order via a per-stream commit cursor that only advances
-- over contiguous completed chunks.

create table if not exists public.indexer_ledger_chunks (
  stream text not null,
  range_start bigint not null,
  range_end bigint not null,
  status text not null default 'pending'
    check (status in ('pending', 'leased', 'completed')),
  lease_holder text,
  lease_heartbeat_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  attempt_count integer not null default 0,
  created_at timestamptz not null default now(),
  primary key (stream, range_start),
  check (range_start <= range_end)
);

-- Lag / pending-work queries and stuck-lease reaping.
create index if not exists indexer_ledger_chunks_stream_status_idx
  on public.indexer_ledger_chunks (stream, status, range_start);
create index if not exists indexer_ledger_chunks_lease_expires_idx
  on public.indexer_ledger_chunks (lease_expires_at)
  where status = 'leased';

-- Per-stream ordered commit cursor. `committed_through` is the highest ledger
-- such that every chunk covering [.., committed_through] is completed.
create table if not exists public.indexer_commit_cursors (
  stream text primary key,
  committed_through bigint,
  updated_at timestamptz not null default now()
);

alter table public.indexer_ledger_chunks enable row level security;
alter table public.indexer_commit_cursors enable row level security;
revoke all on public.indexer_ledger_chunks from anon, authenticated;
revoke all on public.indexer_commit_cursors from anon, authenticated;
grant select, insert, update on public.indexer_ledger_chunks to service_role;
grant select, insert, update on public.indexer_commit_cursors to service_role;

-- Claim the next unleased (pending or expired-lease) chunk for a stream.
-- Row lock serializes concurrent claimers so a chunk is never double-leased.
create or replace function public.claim_indexer_ledger_chunk(
  p_stream text,
  p_holder text,
  p_ttl_seconds integer
)
returns table (
  range_start bigint,
  range_end bigint,
  attempt_count integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start bigint;
  v_end bigint;
  v_attempts integer;
begin
  select c.range_start, c.range_end, c.attempt_count
  into v_start, v_end, v_attempts
  from public.indexer_ledger_chunks c
  where c.stream = p_stream
    and (
      c.status = 'pending'
      or (c.status = 'leased' and c.lease_expires_at <= now())
    )
  order by c.range_start
  limit 1
  for update skip locked;

  if v_start is null then
    return;
  end if;

  update public.indexer_ledger_chunks
  set status = 'leased',
      lease_holder = p_holder,
      lease_heartbeat_at = now(),
      lease_expires_at = now() + make_interval(secs => p_ttl_seconds),
      attempt_count = attempt_count + 1
  where stream = p_stream and range_start = v_start;

  return query select v_start, v_end, v_attempts + 1;
end;
$$;

create or replace function public.heartbeat_indexer_ledger_chunk(
  p_stream text,
  p_range_start bigint,
  p_holder text,
  p_ttl_seconds integer
)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with renewed as (
    update public.indexer_ledger_chunks
    set lease_heartbeat_at = now(),
        lease_expires_at = now() + make_interval(secs => p_ttl_seconds)
    where stream = p_stream
      and range_start = p_range_start
      and status = 'leased'
      and lease_holder = p_holder
      and lease_expires_at > now()
    returning 1
  )
  select exists (select 1 from renewed);
$$;

-- Mark a chunk complete. Idempotent: a chunk already completed stays complete.
create or replace function public.complete_indexer_ledger_chunk(
  p_stream text,
  p_range_start bigint,
  p_holder text
)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with done as (
    update public.indexer_ledger_chunks
    set status = 'completed',
        completed_at = coalesce(completed_at, now()),
        lease_holder = null,
        lease_expires_at = null
    where stream = p_stream
      and range_start = p_range_start
      and (
        (status = 'leased' and lease_holder = p_holder)
        or status = 'completed'
      )
    returning 1
  )
  select exists (select 1 from done);
$$;

-- Advance the ordered commit cursor across contiguous completed chunks.
-- Returns the new committed_through value (null when nothing is committed).
create or replace function public.advance_indexer_commit_cursor(p_stream text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cursor bigint;
  v_next_start bigint;
  v_next_end bigint;
begin
  insert into public.indexer_commit_cursors (stream)
  values (p_stream)
  on conflict (stream) do nothing;

  select committed_through into v_cursor
  from public.indexer_commit_cursors
  where stream = p_stream
  for update;

  loop
    select c.range_start, c.range_end
    into v_next_start, v_next_end
    from public.indexer_ledger_chunks c
    where c.stream = p_stream
      and c.status = 'completed'
      and (v_cursor is null or c.range_start > v_cursor)
    order by c.range_start
    limit 1;

    exit when v_next_start is null;

    -- Stop at the first gap: the next completed chunk must start at or before
    -- the ledger immediately following the current cursor.
    if v_cursor is not null and v_next_start > v_cursor + 1 then
      exit;
    end if;

    v_cursor := v_next_end;
  end loop;

  update public.indexer_commit_cursors
  set committed_through = v_cursor,
      updated_at = now()
  where stream = p_stream;

  return v_cursor;
end;
$$;

revoke all on function public.claim_indexer_ledger_chunk(text, text, integer) from public, anon, authenticated;
revoke all on function public.heartbeat_indexer_ledger_chunk(text, bigint, text, integer) from public, anon, authenticated;
revoke all on function public.complete_indexer_ledger_chunk(text, bigint, text) from public, anon, authenticated;
revoke all on function public.advance_indexer_commit_cursor(text) from public, anon, authenticated;
grant execute on function public.claim_indexer_ledger_chunk(text, text, integer) to service_role;
grant execute on function public.heartbeat_indexer_ledger_chunk(text, bigint, text, integer) to service_role;
grant execute on function public.complete_indexer_ledger_chunk(text, bigint, text) to service_role;
grant execute on function public.advance_indexer_commit_cursor(text) to service_role;
