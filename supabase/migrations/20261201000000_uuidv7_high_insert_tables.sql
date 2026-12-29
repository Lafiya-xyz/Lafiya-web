-- Issue #1092: adopt UUIDv7 for the primary keys of high-insert tables.
--
-- UUIDv7 is time-ordered (48-bit unix-ms prefix), so new rows append to the
-- right edge of the B-tree instead of scattering across it. That reduces page
-- splits, index bloat and WAL per insert on append-mostly tables.
--
-- Scope: only the surrogate `id` primary keys of the high-insert tables are
-- switched. Public/external identifiers (profiles.card_public_id, short link
-- codes, capability tokens, ...) stay random v4 — they are unguessable by
-- design and must not leak creation time.
--
-- No downtime: `alter table ... alter column ... set default` only rewrites
-- the catalog (no table rewrite, no long lock). Existing v4 rows are left
-- untouched; only rows inserted after this migration get a v7 id.

-- ──────────────────────────────────────────────────────────────────────────
-- uuid_generate_v7(): RFC 9562 UUIDv7 in pure SQL.
--
-- Layout: 48-bit big-endian unix milliseconds | version 7 | 12 random bits |
-- variant 10 | 62 random bits. Randomness comes from gen_random_uuid()
-- (pgcrypto/core), which is a CSPRNG-backed v4 UUID; we keep its random bits
-- and overwrite the timestamp/version/variant fields.
-- ──────────────────────────────────────────────────────────────────────────

create or replace function public.uuid_generate_v7()
returns uuid
language sql
volatile
parallel safe
as $$
  select (
    lpad(to_hex((extract(epoch from clock_timestamp()) * 1000)::bigint), 12, '0')
    || '7'
    || substr(v, 14, 3)
    || '8'
    || substr(v, 18, 3)
    || '-'
    || substr(v, 22, 4)
    || '-'
    || substr(v, 27, 12)
  )::uuid
  from (select replace(gen_random_uuid()::text, '-', '') as v) s;
$$;

comment on function public.uuid_generate_v7() is
  'RFC 9562 UUIDv7 (time-ordered). Used as the default for high-insert '
  'surrogate primary keys (issue #1092). Never use for public/external IDs.';

grant execute on function public.uuid_generate_v7() to anon, authenticated, service_role;

-- ──────────────────────────────────────────────────────────────────────────
-- Switch the defaults of the high-insert tables. Catalog-only, no rewrite.
-- ──────────────────────────────────────────────────────────────────────────

-- Card scan / capability access audit stream (partitioned by observed_at).
alter table public.card_access_events
  alter column id set default public.uuid_generate_v7();

-- Transactional outbox (partitioned by created_at).
alter table public.outbox
  alter column id set default public.uuid_generate_v7();

-- Partner webhook delivery attempts.
alter table public.partner_webhook_deliveries
  alter column id set default public.uuid_generate_v7();

-- Operator CLI audit trail.
alter table public.operator_audit_log
  alter column id set default public.uuid_generate_v7();

-- Per-user idempotency keys for destructive Server Actions.
alter table public.idempotency_keys
  alter column id set default public.uuid_generate_v7();
