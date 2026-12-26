-- Idempotency state machine (issue #1151).
--
-- Replaces the single insert_or_fetch_idempotency_key RPC with an explicit
-- claim/complete protocol so that exactly one caller executes the action body
-- per key, results are actually persisted, and a crashed claim can be retried
-- only after its lease expires.
--
-- States: in_progress -> succeeded | failed
--   claim_token  — opaque token held by the caller that won the claim.
--   expires_at   — lease expiry; an in_progress row past this may be re-claimed.
--   response     — stored result (status codes and opaque ids only).

alter table public.idempotency_keys
  add column if not exists status      text        not null default 'succeeded',
  add column if not exists claim_token uuid,
  add column if not exists expires_at  timestamptz,
  add column if not exists updated_at  timestamptz not null default now();

-- Existing rows were written by the old insert-or-fetch path, which stored the
-- final response immediately: they are already terminal.
update public.idempotency_keys
   set status = 'succeeded',
       updated_at = created_at
 where status is null or status = 'succeeded';

alter table public.idempotency_keys
  add constraint idempotency_keys_status_check
    check (status in ('in_progress', 'succeeded', 'failed'));

create index if not exists idempotency_keys_in_progress_expiry_idx
  on public.idempotency_keys(expires_at)
  where status = 'in_progress';

-- ── Claim ──────────────────────────────────────────────────────────────────
-- Returns one of:
--   { outcome: 'claimed',  claim_token }
--   { outcome: 'replay',   response }
--   { outcome: 'in_progress' }
-- Raises IDEMPOTENCY_HASH_MISMATCH / IDEMPOTENCY_ACTION_MISMATCH on conflict.

create or replace function public.claim_idempotency_key(
  p_user_id      uuid,
  p_key          uuid,
  p_action       text,
  p_request_hash text,
  p_lease_seconds integer default 60
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_row   public.idempotency_keys;
  v_token uuid := gen_random_uuid();
begin
  select * into v_row
    from public.idempotency_keys
   where user_id = p_user_id and key = p_key
   for update;

  if found then
    if v_row.action <> p_action then
      raise exception using
        errcode = '23514',
        message = 'IDEMPOTENCY_ACTION_MISMATCH',
        detail  = 'The same idempotency key was submitted for a different action.';
    end if;
    if v_row.request_hash <> p_request_hash then
      raise exception using
        errcode = '23514',
        message = 'IDEMPOTENCY_HASH_MISMATCH',
        detail  = 'The same idempotency key was submitted with a different payload.';
    end if;

    if v_row.status = 'succeeded' then
      return jsonb_build_object('outcome', 'replay', 'response', v_row.response);
    end if;

    if v_row.status = 'in_progress' and v_row.expires_at > now() then
      return jsonb_build_object('outcome', 'in_progress');
    end if;

    -- Failed, or an expired in_progress lease (crashed caller): re-claim.
    update public.idempotency_keys
       set status      = 'in_progress',
           claim_token = v_token,
           expires_at  = now() + make_interval(secs => p_lease_seconds),
           updated_at  = now()
     where id = v_row.id;

    return jsonb_build_object('outcome', 'claimed', 'claim_token', v_token);
  end if;

  insert into public.idempotency_keys(
    user_id, key, action, request_hash, status, claim_token, expires_at
  ) values (
    p_user_id, p_key, p_action, p_request_hash, 'in_progress', v_token,
    now() + make_interval(secs => p_lease_seconds)
  )
  on conflict (user_id, key) do nothing;

  if not found then
    -- Lost the insert race to a concurrent caller.
    return jsonb_build_object('outcome', 'in_progress');
  end if;

  return jsonb_build_object('outcome', 'claimed', 'claim_token', v_token);
end;
$$;

-- ── Complete ───────────────────────────────────────────────────────────────
-- Persists the result for the caller holding the claim token.  Returns true
-- when the row was updated, false when the claim was lost (expired/re-claimed).

create or replace function public.complete_idempotency_key(
  p_user_id      uuid,
  p_key          uuid,
  p_claim_token  uuid,
  p_status       text,
  p_response     jsonb default '{}'
)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_updated integer;
begin
  if p_status not in ('succeeded', 'failed') then
    raise exception using
      errcode = '22023',
      message = 'IDEMPOTENCY_INVALID_STATUS';
  end if;

  update public.idempotency_keys
     set status      = p_status,
         response    = coalesce(p_response, '{}'),
         claim_token = null,
         expires_at  = null,
         updated_at  = now()
   where user_id = p_user_id
     and key = p_key
     and claim_token = p_claim_token
     and status = 'in_progress';

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.claim_idempotency_key(uuid,uuid,text,text,integer) from public;
grant execute on function public.claim_idempotency_key(uuid,uuid,text,text,integer) to service_role;

revoke all on function public.complete_idempotency_key(uuid,uuid,uuid,text,jsonb) from public;
grant execute on function public.complete_idempotency_key(uuid,uuid,uuid,text,jsonb) to service_role;

-- The old single-shot RPC is superseded by claim/complete.
drop function if exists public.insert_or_fetch_idempotency_key(uuid,uuid,text,text,jsonb);
